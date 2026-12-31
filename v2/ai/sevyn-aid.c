/* SevynOS v2 M4.5 — the AI daemon (sevyn-aid).
 *
 * The AI connector, baked into the OS. ANY AI plugs in via this
 * daemon and drives the whole system — no single-AI lock-in
 * (openness lock). The AI acts through the system's permission
 * model, never around it: every action a backend proposes is checked
 * against the AI permission grant before it runs, and anything
 * outside the grant is refused and logged, never executed.
 *
 * Backends are plain executables in the backends directory, one per
 * AI. A backend speaks a tiny line protocol on stdin/stdout: it
 * reads one task line, prints action lines, ends with END. The
 * daemon spawns the selected backend per ASK, so swapping the AI is
 * a SELECT — no code change, no rebuild, no reboot. Three model
 * backends ship in the image (muse-ai, openai-ai, gemini-ai — one
 * per AI, each with its own API key file). No stub backends ship:
 * the provider list is exactly the real model backends installed
 * in the backends directory (test fixtures stage their own).
 *
 * Socket protocol (/run/sevyn-ai.sock, one line in, one line out):
 *   PING              -> OK pong
 *   LIST              -> OK selected=<id> backends=<csv>
 *   SELECT <id>       -> OK selected <id> / ERR unknown backend <id>
 *   STATUS            -> OK selected=<id> backends=<csv> grant=<csv>
 *                        god_mode=<on|off>
 *   RELOAD            -> OK grant reloaded / ERR (old grant kept)
 *   ASK <task...>     -> OK backend=<id> allowed=<n> denied=<m>
 *                        failed=<k>
 *   SESSION <task...> -> the session protocol (P1, phase 2, §1.4.1):
 *                        the backend emits ONE action, the daemon
 *                        executes it (grant-checked) and returns the
 *                        result to the backend, which decides the
 *                        next action. The daemon writes "SESSION"
 *                        then the task line to the backend's stdin;
 *                        after each action it writes back
 *                        "RESULT OK|DENIED|FAILED <detail>".
 *                        The backend ends with END. The per-action
 *                        budget (D8) replaces the single-shot
 *                        timeout: each action gets the backend's
 *                        full timeout from its .limits file
 *                        (the model backends 300 s, others 5 s),
 *                        and the total
 *                        actions are capped by its max_actions
 *                        (the model backends 64, others 32). A timeout with
 *                        partial progress replies OK with the counts
 *                        so far; a timeout with no progress is ERR.
 *   ACTIONS [app]     -> ACTION <json> lines, then OK actions=<n>
 *   INVOKE <app> <action> <json> -> OK invoke ... result=<json> /
 *                        ERR consent_required id=... / ERR <code> ...
 *   STATE <app>       -> OK state app=<id> state=<json> / ERR ...
 *   PENDING           -> PENDING <json> lines (consents awaiting
 *                        the shell), then OK pending=<n>
 *   CONSENT <id> allow|deny|always|confirm
 *                     -> shell-only by convention (see A1 below);
 *                        destructive under God Mode is two-step:
 *                        allow, then confirm
 *   GRANTS            -> GRANT <json> lines, then OK grants=<n>
 *   GRANT <app> <tier|action> <mode> -> set/revoke a per-app grant
 *   MEMORY enable|disable|list|add <text>|delete <id>
 *   RECEIPTS [n]      -> RECEIPT <json> lines, then OK receipts=<n>
 * The harness control serial (/dev/ttyS4) takes the same verbs; its
 * replies go to the console as AID log lines (like appd's ttyS2).
 * SIGHUP also reloads the grant. A failed reload keeps the old
 * grant — reload never fails open.
 *
 * Backend action lines (one per line, then END):
 *   LAUNCH <id>       app.launch   -> appd LAUNCH
 *   FOCUS <id>        app.launch   -> appd FOCUS (raise a running
 *                        app; the host self-heals it on-screen)
 *   CLOSE <id>        app.close    -> appd CLOSE
 *   LIST              app.list     -> appd LIST (count logged)
 *   SET <key> <value> status.set   -> statusd SET
 *   READ <path>       state.read   -> bounded read, logged (no grant
 *                                    needed: reads change nothing)
 *   EXEC <verb...>    cli.exec     -> runs `sevyn` CLI verbs only,
 *                                    never a shell (D5)
 *   WRITE <path> <content> file.write -> bounded write (P1, §1.4.3):
 *                                    only under /data/ or
 *                                    /var/lib/sevyn/, never the
 *                                    pristine bundles; the previous
 *                                    copy is kept as <path>.sevyn-bak;
 *                                    content uses \n escapes (one
 *                                    action line). Grant-checked.
 *   UPDATE [apply]    system.update -> check/apply via the existing
 *                                    updater (P1): UPDATE runs
 *                                    `sevyn update check`; UPDATE
 *                                    apply requests the apply (the
 *                                    device reboots when it lands).
 *                                    God-mode-only by grant (the
 *                                    standard grant has no
 *                                    system.update).
 *   UNINSTALL <id>    app.uninstall (P2, god mode only) -> the
 *                                    registry removal path, with the
 *                                    protected-apps guard (shell +
 *                                    terminal refuse, in any mode)
 *   INSTALL <path>    app.install   (P2, god mode only) -> the
 *                                    .sevyn bundle install path
 *   REBOOT            system.reboot (P2, god mode only) -> the
 *                                    existing `sevyn reboot` path
 *                                    (statusd asks init; the device
 *                                    goes down a second later)
 * Unknown verbs are refused as unknown.
 *   INVOKE <app> <action> <json-params>
 *                     action.invoke.<tier> (A1, typed actions):
 *                     call an app's declared action (manifest
 *                     `agent` block) through grant + risk floor +
 *                     consent. The reply to the backend is an
 *                     OBSERVE line, not RESULT: "OBSERVE ok ..."
 *                     / "OBSERVE error code=... ..." /
 *                     "OBSERVE consent_required id=... ..." (the
 *                     step waits for the shell's CONSENT; nothing
 *                     ran). See the A1 section below.
 *   STATE <app>       action.invoke.routine: the app's declared
 *                     state snapshot, "OBSERVE state ...".
 *
 * God mode (P2, design §2): the standard grant plus every
 * permission the standard grant refuses, as a SEPARATE grant file
 * (/data/ai/grant-god.json) plus a marker (/data/ai/god-mode.json),
 * both on the persistent data disk, default OFF, opt-in only. The
 * daemon loads the god grant only when the marker says god_mode is
 * true AND the god grant parses; a missing or unparseable god grant
 * falls back to the standard grant and logs
 * "AID god grant invalid, standard grant in force". The marker
 * survives a reboot (D2): at startup the daemon logs
 * "AID god mode active" when it is on, never silently. The AI
 * cannot enable god mode — there is no GOD verb and no backend
 * action reaches it; only `sevyn ai god` (CLI) and the Settings
 * toggle, both human-operated, write the marker. Every action the
 * AI takes — allowed, denied, failed — is appended to the audit
 * log (/data/logs/ai-audit.log), one line per action, plus the
 * god-mode enable/disable transitions. An action is refused when
 * the audit log cannot be written (fail-closed); the log rotates
 * at 1 MB to ai-audit.log.1. The daemon also SETs the statusd key
 * ai.god_mode (on/off) on every transition, so the shell's status
 * tray can show the mode mark.
 *
 * Per-backend limits (P0): a backend may ship a `<id>.limits` file
 * next to itself (timeout=<s>, max_actions=<n>); the model
 * backends (muse-ai, openai-ai, gemini-ai) ship 300 s / 64. Every
 * other backend keeps 5 s / 32. The ASK task line
 * is 16 KiB; backend action lines stay 2,048 bytes.
 *
 * Grant (/usr/share/sevyn/ai/grant.json):
 *   {"permissions": ["app.launch", "app.close", "app.list",
 *                    "status.set", "action.invoke.routine",
 *                    "action.invoke.sensitive",
 *                    "action.invoke.destructive"]}
 * The action.invoke.* permissions say which risk tiers are
 * reachable at all; consent + per-app grants (A1) sit on top.
 * A missing or unparseable grant is fatal: the daemon refuses to
 * start rather than run an AI with an unknown grant (fail-closed).
 * God mode (P2) is a second grant, /data/ai/grant-god.json, plus
 * the marker /data/ai/god-mode.json — see the god-mode section
 * above. A broken god grant degrades to the standard grant, never
 * to "no grant"; a broken standard grant still refuses to start,
 * god mode or not.
 *
 * Selection is persisted to /data/ai-selected.json (falling back to
 * /run/ai-selected.json when there is no data disk) so the user's
 * choice survives a reboot. Settings changes it through
 * `sevyn ai select` (same CLI the Terminal uses).
 *
 * History (P9c): conversations persist on disk, one file per
 * conversation under /data/ai/chats/ (<id>.txt — a `CHAT <id>`
 * header line, then one `U <escaped>` / `A <escaped>` line per
 * turn, the same WRITE escaping the backend protocol uses), so a
 * daemon restart or a reboot does not lose them. The daemon saves
 * a conversation at the end of every turn (and on a failed turn,
 * so the question asked is kept); CHAT END frees the in-memory
 * slot but keeps the file, and CHAT LIST / CHAT OPEN let the
 * sidebar list past conversations and reopen one. The disk holds
 * at most MAX_CHATS conversations: opening a 17th evicts the
 * oldest closed file, and a conversation holds at most
 * MAX_CHAT_TURNS turns (the in-memory drop-oldest-pair rule
 * bounds the file too). Persistence is best-effort — a save that
 * fails is logged and the turn still completes; a corrupt file is
 * skipped at open, never fatal. The grant model, the audit log,
 * and the god gate do not change: persistence stores only the
 * conversation text.
 *
 * Lock gate (P5, lock-screen program): while the device is
 * locked, every socket verb refuses with "ERR device locked"
 * (run_verb checks first), and an ASK / SESSION / CHAT turn
 * whose device locks mid-run fails its next action the same way
 * (run_one_action checks before every action, returning -3; the
 * callers abort with "ERR device locked" and never retry or
 * queue the action for after unlock). The locked state lives in
 * Genesis (P1): the daemon asks the compositor over the bridge
 * socket (`lock-status` op, `lock_is_locked()`). A query that
 * cannot be answered (no compositor socket, no reply) is NOT
 * locked — there is no session lock without a live compositor —
 * so the AI keeps working on headless runs and in host tests.
 * The AI cannot unlock the device: there is no verb for it; the
 * passcode is human-entered on the pad only.
 *
 * Env overrides (host tests): SEVYN_AI_SOCK, SEVYN_AI_CTL,
 * SEVYN_AI_BACKENDS_DIR, SEVYN_AI_GRANT, SEVYN_AI_SELECTED,
 * SEVYN_AI_APPD_SOCK, SEVYN_AI_STATUS_SOCK, SEVYN_AI_CLI (the
 * `sevyn` binary EXEC runs; default /usr/local/bin/sevyn),
 * SEVYN_AI_READ_ROOT (test-only: the one directory READ may touch,
 * replacing /data/ + /var/lib/sevyn/), SEVYN_AI_WRITE_ROOT
 * (test-only: the one directory WRITE may touch, same replacement),
 * SEVYN_AI_GOD_GRANT, SEVYN_AI_GOD_MARKER, SEVYN_AI_AUDIT_LOG
 * (test-only: the god-mode grant, marker, and audit log paths),
 * SEVYN_AI_CHATS_DIR (test-only: the persisted-conversation
 * directory; default /data/ai/chats),
 * SEVYN_AI_RELAY_AGENT_MARKER (the relay agent-enable marker;
 * default /data/ai/relay-agent.json),
 * SEVYN_COMPOSITOR_SOCK (test-only: the compositor bridge socket
 * the lock gate queries; default $XDG_RUNTIME_DIR/
 * sevyn-compositor.sock, /run/sevyn-compositor.sock when unset).
 * A1 typed actions: SEVYN_AI_APPS_DIR (installed-app manifests,
 * default /var/lib/sevyn/apps), SEVYN_AI_ACTION_DIR (the request/
 * result queue, default /data/ai/actions), SEVYN_AI_ACTION_GRANTS
 * (per-app action grants, default /data/ai/action-grants.json),
 * SEVYN_AI_RECEIPTS (default /data/ai/receipts.jsonl),
 * SEVYN_AI_MEMORY (default /data/ai/memory.json),
 * SEVYN_AI_CONSENT_TIMEOUT_S (default 120),
 * SEVYN_AI_ACTION_TIMEOUT_S (default 30),
 * SEVYN_AI_ACTION_LAUNCH_GRACE_MS (default 500).
 *
 * Build: gcc, libc only (+ the M3 JSON parser for the grant).
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <regex.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#include "json.h"

#define DEFAULT_SOCK "/run/sevyn-ai.sock"
#define DEFAULT_CTL "/dev/ttyS4"
#define DEFAULT_BACKENDS_DIR "/usr/share/sevyn/ai/backends"
#define DEFAULT_GRANT "/usr/share/sevyn/ai/grant.json"
#define DEFAULT_SELECTED "/data/ai-selected.json"
#define FALLBACK_SELECTED "/run/ai-selected.json"
#define DEFAULT_APPD_SOCK "/run/sevyn-apps.sock"
#define DEFAULT_STATUS_SOCK "/run/sevyn-status.sock"

#define LINE_CAP 2048
/* A backend ERR chatter line stashed for the reply (a model
 * backend's longest is "OpenAI API unreachable: " plus a <=255-byte
 * transport error).
 * The reply carries it as error=<text> so a 0/0/0 names its cause. */
#define BACKEND_ERR_CAP 512
/* The final prose answer (phase 3, B1): a model backend emits its
 * TEXT line
 * capped at 8 KiB; the daemon stashes it in a TEXT_CAP+1 slot (the
 * backend's TEXT can be exactly TEXT_CAP, and a TEXT_CAP stash would
 * truncate its last char) and carries it in the CHAT reply. */
#define TEXT_CAP (8 * 1024)
/* Conversations (phase 3, B1): at most this many open at once, this
 * many turns each. A stored turn must hold the largest TEXT the
 * backend can emit (TEXT_CAP) plus its NUL — a shorter slot would
 * drop the tail of a long answer from memory. P9c: the store is
 * persisted on disk (one file per conversation under
 * DEFAULT_CHATS_DIR), so it survives the daemon; the in-memory
 * slots are only the open conversations, and CHAT END frees a
 * slot while the file stays for reopening. */
#define MAX_CHATS 16
#define MAX_CHAT_TURNS 32
#define MAX_CHAT_MSG (TEXT_CAP + 1)
/* The ASK task line (P0): a real agent task plus attached context
 * does not fit in 2,048 bytes. Backend action lines stay LINE_CAP
 * (actions are short by construction); only the task-carrying
 * buffers grow to TASK_CAP. */
#define TASK_CAP 16384
/* History persistence (P9c): conversations live on disk under
 * this directory, one file per conversation (<id>.txt). The list
 * reply truncates a conversation's title to this many bytes (a
 * UTF-8-safe cut — never mid-sequence), and one OPEN reply carries
 * at most this many HISTORY bytes, newest first, so the reply
 * always fits the host exec's 64 KiB output cap with room to
 * spare; the OK line reports turns=<total> shown=<sent> when the
 * budget trims the oldest turns from the display (the daemon
 * still holds the full history in memory for the next turn). */
#define DEFAULT_CHATS_DIR "/data/ai/chats"
#define CHAT_TITLE_LEN 80
#define CHAT_OPEN_BUDGET (48 * 1024)
#define MAX_CLIENTS 16
#define MAX_BACKENDS 32
#define MAX_ACTIONS 32
#define BACKEND_TIMEOUT_S 5
/* Per-backend limits (P0): the defaults above are right for keyword
 * stubs and wrong for a model round-trip. A backend may ship a
 * `<id>.limits` file next to itself (timeout=<s>, max_actions=<n>);
 * the daemon reads it when the backend runs. Clamped to sane
 * bounds, so a bad limits file cannot remove the timeout. */
#define LIMITS_TIMEOUT_MAX_S 3600
#define LIMITS_ACTIONS_MAX 256
/* READ executor (P0): one read is capped, so a backend cannot pull
 * an unbounded file into the audit trail. */
#define READ_CAP 65536
/* EXEC executor (P0): runs `sevyn` CLI verbs only, never a shell
 * (D5). The CLI path has a host-test override. */
#define DEFAULT_CLI "/usr/local/bin/sevyn"
/* WRITE executor (P1, §1.4.3): a file the AI replaces must be one
 * it could have fully read, so the existing file is capped at the
 * READ cap — replacing a larger file would destroy content the
 * backend never saw. The wire content is bounded by the action line
 * (LINE_CAP); newlines ride as \n escapes. */
#define WRITE_EXISTING_CAP READ_CAP
/* UPDATE executor (P1): the check waits like an EXEC (30 s); the
 * apply is requested, not awaited — the CLI child downloads and the
 * device reboots when it lands, so the daemon only waits long
 * enough to catch an immediate failure. */
#define UPDATE_CHECK_TIMEOUT_S 30
/* EXEC timeouts: most verbs are instant; a build verb (app
 * build/apply, shell component apply/build — bundler + hermesc +
 * sign + install + launch) legitimately runs far past the 30 s
 * bound on device, and killing it mid-build read as a mysterious
 * build failure. `app apply` was missing from the build list
 * (2026-12-30, GF65: "the AI can build an app, but the app won't
 * open"): the daemon SIGKILLed the CLI at 30 s, the orphaned node
 * bundler finished the .sevyn bundle, but install + launch never
 * ran — built, never opened. Env overrides exist so the host test
 * can prove the classification with scaled-down bounds. */
#define EXEC_TIMEOUT_S 30
#define EXEC_BUILD_TIMEOUT_S 180
/* Flash verbs download + verify + write a phone image; the host
 * exec bound for them is 900 s, and killing one mid-write is the
 * worst outcome. auto-status stays on the short bound. */
#define EXEC_FLASH_TIMEOUT_S 900
static int exec_timeout_s(int build)
{
    const char *v = getenv(build == 2 ? "SEVYN_AID_EXEC_FLASH_TIMEOUT_S"
                           : build ? "SEVYN_AID_EXEC_BUILD_TIMEOUT_S"
                                   : "SEVYN_AID_EXEC_TIMEOUT_S");
    if (v && *v) {
        int n = atoi(v);
        if (n >= 1 && n <= 3600)
            return n;
    }
    return build == 2 ? EXEC_FLASH_TIMEOUT_S
           : build    ? EXEC_BUILD_TIMEOUT_S
                      : EXEC_TIMEOUT_S;
}
#define UPDATE_APPLY_WAIT_S 5
/* Pristine stock bundles: the offline reinstall source, never
 * writable by the AI in any mode (design §3.5). */
#define PRISTINE_PREFIX "/usr/share/sevyn/pristine/"
/* God mode (P2, design §2.4): the god grant + marker live on the
 * persistent data disk, never in the image. The audit log is the
 * dedicated, append-only trail (§2.5); it rotates at 1 MB. */
#define DEFAULT_GOD_GRANT "/data/ai/grant-god.json"
#define DEFAULT_GOD_MARKER "/data/ai/god-mode.json"
#define DEFAULT_AUDIT_LOG "/data/logs/ai-audit.log"
#define AUDIT_ROTATE_BYTES (1024 * 1024)
/* The statusd key the daemon SETs on every god-mode transition, so
 * the shell's status tray can show the mode mark (D1). */
#define GOD_MODE_STATUS_KEY "ai.god_mode"
/* AI relay (Phase 2, design §5): the agent-enable marker — its
 * existence at boot means the relay is enabled for this boot — and
 * the statusd key the daemon SETs on relay transitions (off/idle/on)
 * so the tray can show the live-session mark. The daemon never SETs
 * "off": the CLI sets it on disable, and statusd's default is off. */
#define DEFAULT_RELAY_AGENT_MARKER "/data/ai/relay-agent.json"
#define RELAY_STATUS_KEY "ai.relay"
/* REBOOT executor (P2): `sevyn reboot` asks statusd and exits 0
 * once the request is sent; the 30 s bound is the same as EXEC, so
 * a wedged CLI cannot stall the daemon. */
#define REBOOT_TIMEOUT_S 30

static const char *g_sock_path;
static const char *g_ctl_path;
static const char *g_backends_dir;
static const char *g_grant_path;
static const char *g_selected_path;
static const char *g_appd_sock;
static const char *g_status_sock;
static const char *g_cli_path;
/* God mode (P2): the runtime god grant, the marker, and the audit
 * log. Env-overridable for the host tests; the production defaults
 * are the /data paths above. */
static const char *g_god_grant_path;
static const char *g_god_marker_path;
static const char *g_audit_path;
/* AI relay (Phase 2): the agent-enable marker path (env-overridable
 * for the host tests; the production default is the /data path
 * above) and the daemon's own view of the relay state — what STATUS
 * reports and what the tray reads via statusd. "off" is the default;
 * "idle" once the marker exists at boot; "on" while a relay SESSION
 * is live. */
static const char *g_relay_agent_marker_path;
static const char *g_relay = "off";
/* History persistence (P9c): the directory holding one <id>.txt
 * per conversation (env-overridable for the host tests; the
 * production default is the /data path above). */
static const char *g_chats_dir;
/* A1 typed actions: catalog source, request/result queue, per-app
 * grants, receipts, memory (env-overridable for the host tests;
 * production defaults are the /var + /data paths in the A1
 * section). */
static const char *g_apps_dir;
static const char *g_action_dir;
static const char *g_action_grants_path;
static const char *g_receipts_path;
static const char *g_memory_path;
/* 1 while the god grant is the live grant, 0 while the standard
 * grant governs. Set only by eval_god_mode(), never by a backend. */
static int g_god_mode = 0;
/* Phase 3 (B1): the conversation id of the CHAT turn currently
 * running, or "" outside a turn. audit_append() tags the turn's
 * actions with it. Single-threaded poll loop, so set/clear around
 * run_session() is safe. */
static char g_chat_id[32];

/* Forward: defined after status_set() (it SETs the statusd key on
 * transitions); reload_grant() calls it, so it is declared here. */
static int eval_god_mode(void);
/* A1 typed actions (defined in the A1 section, after the lock
 * gate): the invoke core run_one_action delegates INVOKE/STATE
 * to, the catalog line run_session offers the backend, and the
 * consent expiry/lock-withdraw tick the main loop and run_verb
 * call. struct action is defined with the action verbs below. */
struct action;
static int a1_run_action(const struct action *a, char *detail,
                         size_t detail_cap, int via_relay);
/* A1 control verb runner (reply_fn is defined with the A1 section;
 * the function-pointer type is spelled out here for exec_cli). */
static int a1_run_verb(const char *verb, char *arg,
                       void (*reply)(void *, const char *), void *ctx,
                       int from_ctl);
static char *a1_catalog_history_line(void);
static void a1_tick(void);
/* Test-only read root (SEVYN_AI_READ_ROOT): when set, READ may only
 * touch paths under it (the host test cannot write /data). Unset in
 * production, where the /data/ + /var/lib/sevyn/ roots apply. */
static const char *g_read_root;
/* Test-only write root (SEVYN_AI_WRITE_ROOT): when set, WRITE may
 * only touch paths under it (the host test cannot write /data).
 * Unset in production, where the /data/ + /var/lib/sevyn/ roots
 * apply. The pristine exclusion holds either way. */
static const char *g_write_root;
static int g_console_fd = -1;
static volatile sig_atomic_t g_stop = 0;
/* Set by the SIGHUP handler; the main loop reloads the grant when
 * it sees this (P0 grant reload). */
static volatile sig_atomic_t g_reload = 0;

static void on_signal(int sig)
{
    (void)sig;
    g_stop = 1;
}

static void on_sighup(int sig)
{
    (void)sig;
    g_reload = 1;
}

static const char *env_or(const char *name, const char *dflt)
{
    const char *v = getenv(name);
    return (v && *v) ? v : dflt;
}

/* Retrying console writer (same pattern as statusd / appd). */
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
    char buf[2048];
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

/* Read a whole file (up to cap bytes). Returns malloc'd text or NULL. */
static char *read_file_cap(const char *path, size_t cap)
{
    FILE *f = fopen(path, "r");
    if (!f)
        return NULL;
    char *buf = malloc(cap + 1);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    size_t n = fread(buf, 1, cap, f);
    fclose(f);
    buf[n] = '\0';
    return buf;
}

/* Atomic write: tmp file in the same directory + rename. */
static int write_file_atomic(const char *path, const char *data)
{
    char tmp[4096];
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    FILE *f = fopen(tmp, "w");
    if (!f)
        return -1;
    size_t len = strlen(data);
    if (fwrite(data, 1, len, f) != len) {
        fclose(f);
        unlink(tmp);
        return -1;
    }
    if (fclose(f) != 0) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, path) != 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

/* ------------------------------------------------------------------ */
/* audit log (P2, design §2.5)                                         */
/* ------------------------------------------------------------------ */

/* The dedicated, append-only audit trail: one line per action the
 * AI takes (allowed, denied, failed) plus the god-mode
 * enable/disable transitions. The daemon owns the file and appends
 * to it; no backend verb reaches it. An action is refused when the
 * log cannot be written (fail-closed) — see audit_probe() in
 * run_one_action. The log rotates at 1 MB to <path>.1. */

/* UTC ISO-8601 timestamp, "2026-11-25T16:30:00Z". */
static void audit_timestamp(char *out, size_t cap)
{
    time_t now = time(NULL);
    struct tm tmv;
    if (gmtime_r(&now, &tmv) == NULL) {
        snprintf(out, cap, "1970-01-01T00:00:00Z");
        return;
    }
    strftime(out, cap, "%Y-%m-%dT%H:%M:%SZ", &tmv);
}

/* Create the audit log's parent directory (best-effort: the probe
 * below is what decides writability). */
static void audit_mkdir_parent(void)
{
    char dir[4000];
    const char *slash = strrchr(g_audit_path, '/');
    if (!slash || slash == g_audit_path)
        return;
    size_t n = (size_t)(slash - g_audit_path);
    if (n >= sizeof(dir))
        return;
    memcpy(dir, g_audit_path, n);
    dir[n] = '\0';
    /* mkdir -p by hand: the parent of /data/logs is /data, which
     * exists on a real device; the loop covers a host-test tmp dir
     * whose parents may not. */
    for (char *p = dir + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            mkdir(dir, 0755);
            *p = '/';
        }
    }
    mkdir(dir, 0755);
}

/* Rotate the log when it passes the cap: <path> becomes <path>.1
 * (the previous .1 is dropped). Best-effort — a failed rotation
 * never fails the action; the append below still runs. */
static void audit_rotate_if_needed(void)
{
    struct stat st;
    if (stat(g_audit_path, &st) != 0)
        return;
    if (!S_ISREG(st.st_mode) || st.st_size <= (off_t)AUDIT_ROTATE_BYTES)
        return;
    char old[4096];
    size_t n = strlen(g_audit_path);
    if (n + 3 > sizeof(old))
        return;
    memcpy(old, g_audit_path, n);
    memcpy(old + n, ".1", 3);
    unlink(old);
    rename(g_audit_path, old);
}

/* Prove the audit log is writable without writing a line: open it
 * in append mode (creating it and its parent first) and close it.
 * Returns 0 when writable, -1 when not. run_one_action calls this
 * BEFORE executing anything, so a broken log refuses the action
 * instead of letting it run unlogged (fail-closed). */
static int audit_probe(void)
{
    audit_mkdir_parent();
    audit_rotate_if_needed();
    int fd = open(g_audit_path, O_WRONLY | O_APPEND | O_CREAT, 0644);
    if (fd < 0)
        return -1;
    close(fd);
    return 0;
}

/* Append one audit line. Returns 0 on success, -1 when the line
 * could not be written. The caller has already probed, so a failure
 * here is a race (disk full mid-action) — it is logged to the
 * console, but the action's outcome stands (it already ran).
 *
 * Phase 2 relay (design §4.4): via_relay marks relay-driven
 * actions with " via=relay" after god_mode — additive, so on-device
 * lines (via_relay 0) are byte-identical to before and existing
 * tooling keeps working. */
static int audit_append(const char *actor, const char *action_line,
                        const char *result, const char *detail,
                        int via_relay)
{
    char ts[32];
    audit_timestamp(ts, sizeof(ts));
    char line[2048];
    /* Phase 3 (B1): a CHAT turn's actions carry its conversation id
     * after the via=relay slot, so the audit trail shows which
     * conversation acted. Empty outside a turn. */
    char chat_tag[40];
    if (g_chat_id[0])
        snprintf(chat_tag, sizeof(chat_tag), " chat=%s", g_chat_id);
    else
        chat_tag[0] = '\0';
    int n = snprintf(line, sizeof(line), "%s %s god_mode=%s%s%s %s %s %s\n",
                     ts, actor, g_god_mode ? "on" : "off",
                     via_relay ? " via=relay" : "", chat_tag, action_line,
                     result, detail ? detail : "");
    if (n < 0)
        return -1;
    if ((size_t)n >= sizeof(line))
        n = (int)sizeof(line) - 1;
    audit_rotate_if_needed();
    int fd = open(g_audit_path, O_WRONLY | O_APPEND | O_CREAT, 0644);
    if (fd < 0)
        return -1;
    size_t off = 0;
    while (off < (size_t)n) {
        ssize_t w = write(fd, line + off, (size_t)n - off);
        if (w <= 0)
            break;
        off += (size_t)w;
    }
    close(fd);
    return off == (size_t)n ? 0 : -1;
}

/* ------------------------------------------------------------------ */
/* grant                                                               */
/* ------------------------------------------------------------------ */

/* The AI permission grant: the action permissions the connector
 * allows. Anything not listed here is refused, never executed. */
static char **g_grant = NULL;
static size_t g_ngrant = 0;

static int grant_has(const char *perm)
{
    for (size_t i = 0; i < g_ngrant; i++)
        if (strcmp(g_grant[i], perm) == 0)
            return 1;
    return 0;
}

/* Parse a grant file into a fresh permissions array (the caller
 * owns it). Returns 0 on success, -1 with a one-line reason in err.
 * The live grant is never touched by this helper, so a failed reload
 * cannot clobber it — reload never fails open. */
static int parse_grant_file(const char *path, char ***out,
                            size_t *nout, char *err, size_t errcap)
{
    char *text = read_file_cap(path, 65536);
    if (!text) {
        snprintf(err, errcap, "cannot read grant %s: %s", path,
                 strerror(errno));
        return -1;
    }
    char jerr[256];
    jval_t *root = json_parse(text, jerr, sizeof(jerr));
    if (!root) {
        snprintf(err, errcap, "grant %s is not valid JSON: %s", path,
                 jerr);
        free(text);
        return -1;
    }
    const jval_t *perms = json_obj_get(root, "permissions");
    if (!perms || perms->type != J_ARR) {
        snprintf(err, errcap, "grant %s has no permissions array",
                 path);
        json_free(root);
        free(text);
        return -1;
    }
    size_t n = json_arr_len(perms);
    char **grant = calloc(n ? n : 1, sizeof(char *));
    if (!grant) {
        snprintf(err, errcap, "out of memory");
        json_free(root);
        free(text);
        return -1;
    }
    size_t count = 0;
    for (size_t i = 0; i < n; i++) {
        const char *s = json_str(json_arr_get(perms, i));
        if (!s) {
            snprintf(err, errcap,
                     "grant %s has a non-string permission", path);
            for (size_t j = 0; j < count; j++)
                free(grant[j]);
            free(grant);
            json_free(root);
            free(text);
            return -1;
        }
        grant[count] = strdup(s);
        if (!grant[count]) {
            snprintf(err, errcap, "out of memory");
            for (size_t j = 0; j < count; j++)
                free(grant[j]);
            free(grant);
            json_free(root);
            free(text);
            return -1;
        }
        count++;
    }
    json_free(root);
    free(text);
    *out = grant;
    *nout = count;
    return 0;
}

static void free_grant(char **grant, size_t n)
{
    if (!grant)
        return;
    for (size_t i = 0; i < n; i++)
        free(grant[i]);
    free(grant);
}

/* Load the grant JSON: {"permissions": [...]}. Fatal on any failure
 * (missing file, bad JSON, wrong shape) — fail closed. */
static int load_grant(void)
{
    char err[256];
    char **grant = NULL;
    size_t n = 0;
    if (parse_grant_file(g_grant_path, &grant, &n, err, sizeof(err)) != 0) {
        log_line("AID fatal: %s", err);
        return -1;
    }
    g_grant = grant;
    g_ngrant = n;
    log_line("AID grant loaded (%zu permissions)", g_ngrant);
    return 0;
}

/* Re-read the grant file and swap it in, so god mode can switch on
 * and off without a daemon restart (P0). A failed reload keeps the
 * old grant and logs it — reload never fails open. Returns 0 when
 * the new grant is live, -1 when the old one was kept. The standard
 * grant is always re-read first (it is the fallback); eval_god_mode
 * then decides whether the live grant is the standard or the god
 * one, from the marker. */
static int reload_grant(void)
{
    char err[256];
    char **grant = NULL;
    size_t n = 0;
    if (parse_grant_file(g_grant_path, &grant, &n, err, sizeof(err)) != 0) {
        log_line("AID grant reload failed: %s (keeping old grant)",
                 err);
        return -1;
    }
    free_grant(g_grant, g_ngrant);
    g_grant = grant;
    g_ngrant = n;
    log_line("AID grant reloaded (%zu permissions)", g_ngrant);
    /* The live grant may be the god one (or fall back to this
     * standard one) — the marker decides, not the reload. */
    eval_god_mode();
    return 0;
}

static void grant_csv(char *out, size_t cap)
{
    size_t n = 0;
    out[0] = '\0';
    for (size_t i = 0; i < g_ngrant; i++) {
        int w = snprintf(out + n, cap - n, "%s%s", i ? "," : "",
                         g_grant[i]);
        if (w < 0 || (size_t)w >= cap - n)
            break;
        n += (size_t)w;
    }
}

/* ------------------------------------------------------------------ */
/* backends                                                            */
/* ------------------------------------------------------------------ */

static char g_backends[MAX_BACKENDS][128];
static size_t g_nbackends = 0;

static int cmp_str(const void *a, const void *b)
{
    return strcmp((const char *)a, (const char *)b);
}

/* Scan the backends directory: every executable regular file is a
 * backend; its id is its filename. Sorted, so LIST order is stable. */
static void scan_backends(void)
{
    g_nbackends = 0;
    DIR *d = opendir(g_backends_dir);
    if (!d) {
        log_line("AID backends dir %s unreadable: %s", g_backends_dir,
                 strerror(errno));
        return;
    }
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] == '.')
            continue;
        if (g_nbackends >= MAX_BACKENDS)
            break;
        char full[4096];
        snprintf(full, sizeof(full), "%s/%s", g_backends_dir,
                 de->d_name);
        struct stat st;
        if (stat(full, &st) != 0 || !S_ISREG(st.st_mode))
            continue;
        if (access(full, X_OK) != 0)
            continue;
        snprintf(g_backends[g_nbackends], sizeof(g_backends[0]), "%s",
                 de->d_name);
        g_nbackends++;
    }
    closedir(d);
    qsort(g_backends, g_nbackends, sizeof(g_backends[0]), cmp_str);
}

static int backend_index(const char *id)
{
    for (size_t i = 0; i < g_nbackends; i++)
        if (strcmp(g_backends[i], id) == 0)
            return (int)i;
    return -1;
}

static void backends_csv(char *out, size_t cap)
{
    size_t n = 0;
    out[0] = '\0';
    for (size_t i = 0; i < g_nbackends; i++) {
        int w = snprintf(out + n, cap - n, "%s%s", i ? "," : "",
                         g_backends[i]);
        if (w < 0 || (size_t)w >= cap - n)
            break;
        n += (size_t)w;
    }
}

/* Per-backend limits (P0): a backend may ship a `<id>.limits` file
 * next to itself with `timeout=<seconds>` and `max_actions=<n>`,
 * one per line. Missing file, bad lines, and out-of-range values
 * all fall back to the defaults — a bad limits file cannot remove
 * the timeout or the action cap. */
static void read_backend_limits(const char *id, int *timeout_s,
                                size_t *max_actions)
{
    *timeout_s = BACKEND_TIMEOUT_S;
    *max_actions = MAX_ACTIONS;
    char path[4096];
    snprintf(path, sizeof(path), "%s/%s.limits", g_backends_dir, id);
    char *text = read_file_cap(path, 4096);
    if (!text)
        return;
    char *save = NULL;
    for (char *line = strtok_r(text, "\n", &save); line;
         line = strtok_r(NULL, "\n", &save)) {
        while (*line == ' ' || *line == '\t')
            line++;
        if (strncmp(line, "timeout=", 8) == 0) {
            long v = strtol(line + 8, NULL, 10);
            if (v >= 1 && v <= LIMITS_TIMEOUT_MAX_S)
                *timeout_s = (int)v;
        } else if (strncmp(line, "max_actions=", 12) == 0) {
            long v = strtol(line + 12, NULL, 10);
            if (v >= 1 && v <= (long)LIMITS_ACTIONS_MAX)
                *max_actions = (size_t)v;
        }
    }
    free(text);
}

/* ------------------------------------------------------------------ */
/* selection (persisted)                                               */
/* ------------------------------------------------------------------ */

/* Default provider when nothing is persisted (and the fallback
 * when a persisted selection names a backend that no longer
 * ships, e.g. a removed stub): gemini-ai. */
#define DEFAULT_BACKEND "gemini-ai"
static char g_selected[128] = DEFAULT_BACKEND;

static void load_selection(void)
{
    /* Primary first, then the tmpfs fallback (a daemon restart in a
     * boot without a data disk still finds the choice). */
    char *text = read_file_cap(g_selected_path, 256);
    if (!text && strcmp(g_selected_path, FALLBACK_SELECTED) != 0)
        text = read_file_cap(FALLBACK_SELECTED, 256);
    if (!text) {
        /* No persisted selection yet: default stands. */
        return;
    }
    /* Trim trailing whitespace/newlines. */
    size_t n = strlen(text);
    while (n > 0 && (text[n - 1] == '\n' || text[n - 1] == '\r' ||
                     text[n - 1] == ' ' || text[n - 1] == '\t'))
        text[--n] = '\0';
    if (n > 0 && n < sizeof(g_selected))
        snprintf(g_selected, sizeof(g_selected), "%s", text);
    free(text);
}

static int save_selection(void)
{
    char data[256];
    snprintf(data, sizeof(data), "%s\n", g_selected);
    if (write_file_atomic(g_selected_path, data) == 0)
        return 0;
    /* The data disk may be absent (no /data mount): fall back to the
     * tmpfs path so the choice still holds for this boot. */
    if (strcmp(g_selected_path, FALLBACK_SELECTED) != 0) {
        g_selected_path = FALLBACK_SELECTED;
        return write_file_atomic(g_selected_path, data);
    }
    return -1;
}

/* ------------------------------------------------------------------ */
/* downstream clients: appd + statusd                                  */
/* ------------------------------------------------------------------ */

/* Connect to a Unix socket. -1 on failure. */
static int sock_connect(const char *path)
{
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0)
        return -1;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) {
        close(fd);
        return -1;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

/* Send one line (with trailing newline). */
static int sock_send_line(int fd, const char *line)
{
    char buf[LINE_CAP + 2];
    size_t n = strlen(line);
    if (n + 1 >= sizeof(buf))
        return -1;
    memcpy(buf, line, n);
    buf[n++] = '\n';
    size_t off = 0;
    while (off < n) {
        ssize_t w = write(fd, buf + off, n - off);
        if (w <= 0)
            return -1;
        off += (size_t)w;
    }
    return 0;
}

/* Read one line (up to the newline), with a 5 s deadline. Returns
 * the length, 0 on EOF, -1 on error/timeout. */
static int sock_read_line(int fd, char *buf, size_t cap)
{
    size_t n = 0;
    while (n + 1 < cap) {
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int pr = poll(&pfd, 1, 5000);
        if (pr <= 0)
            return -1;
        char c;
        ssize_t r = read(fd, &c, 1);
        if (r == 0)
            return n == 0 ? 0 : (int)n;
        if (r < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        if (c == '\n')
            break;
        buf[n++] = c;
    }
    buf[n] = '\0';
    return (int)n;
}

/* One appd verb: connect, send, read one reply line. Returns 0 when
 * the reply starts with "OK ", -1 otherwise (reason in err). */
static int appd_call(const char *verb_line, char *err, size_t errcap)
{
    int fd = sock_connect(g_appd_sock);
    if (fd < 0) {
        snprintf(err, errcap, "cannot reach appd");
        return -1;
    }
    int rc = -1;
    if (sock_send_line(fd, verb_line) == 0) {
        char line[LINE_CAP];
        int n = sock_read_line(fd, line, sizeof(line));
        if (n > 0 && strncmp(line, "OK ", 3) == 0) {
            rc = 0;
        } else if (n > 0) {
            snprintf(err, errcap, "%s", line);
        } else {
            snprintf(err, errcap, "no reply from appd");
        }
    } else {
        snprintf(err, errcap, "cannot talk to appd");
    }
    close(fd);
    return rc;
}

/* appd LIST: count the APP lines (replies are APP <line> ... then
 * "OK list"). Returns the count, or -1 on failure. */
static int appd_list_count(char *err, size_t errcap)
{
    int fd = sock_connect(g_appd_sock);
    if (fd < 0) {
        snprintf(err, errcap, "cannot reach appd");
        return -1;
    }
    int count = -1;
    if (sock_send_line(fd, "LIST") == 0) {
        count = 0;
        for (;;) {
            char line[LINE_CAP];
            int n = sock_read_line(fd, line, sizeof(line));
            if (n <= 0) {
                count = -1;
                snprintf(err, errcap, "no reply from appd");
                break;
            }
            if (strncmp(line, "OK ", 3) == 0)
                break;
            if (strncmp(line, "APP ", 4) == 0)
                count++;
        }
    } else {
        snprintf(err, errcap, "cannot talk to appd");
    }
    close(fd);
    return count;
}

/* statusd SET: fire-and-forget — statusd sends no reply, it
 * broadcasts the new value (and logs STATUSD SET, which is what the
 * harness asserts on). */
static int status_set(const char *key, const char *val, char *err,
                      size_t errcap)
{
    int fd = sock_connect(g_status_sock);
    if (fd < 0) {
        snprintf(err, errcap, "cannot reach statusd");
        return -1;
    }
    char line[LINE_CAP];
    snprintf(line, sizeof(line), "SET %s %s", key, val);
    int rc = sock_send_line(fd, line);
    if (rc != 0)
        snprintf(err, errcap, "cannot talk to statusd");
    close(fd);
    return rc;
}

/* ------------------------------------------------------------------ */
/* god mode (P2, design §2.4)                                          */
/* ------------------------------------------------------------------ */

/* Read the god-mode marker: {"god_mode": true,
 * "enabled_at": "<iso>", "enabled_by": "cli"|"settings"}. Returns 1
 * when the marker says god mode is on (and copies enabled_by out),
 * 0 otherwise — a missing marker, an unparseable one, or god_mode
 * false all mean OFF. A corrupt marker is never an enable: it logs
 * and falls back to standard, the same fail-closed rule as a bad
 * god grant. */
static int read_god_marker(char *enabled_by, size_t cap)
{
    if (enabled_by && cap > 0)
        enabled_by[0] = '\0';
    char *text = read_file_cap(g_god_marker_path, 4096);
    if (!text)
        return 0;
    char jerr[256];
    jval_t *root = json_parse(text, jerr, sizeof(jerr));
    if (!root) {
        log_line("AID god marker invalid, standard grant in force: %s",
                 jerr);
        free(text);
        return 0;
    }
    int on = json_bool(json_obj_get(root, "god_mode"), 0);
    const char *by = json_str(json_obj_get(root, "enabled_by"));
    if (on && by && enabled_by)
        snprintf(enabled_by, cap, "%s", by);
    json_free(root);
    free(text);
    return on;
}

/* Decide the live grant from the marker. Called at startup (after
 * load_grant) and on every RELOAD/SIGHUP. The standard grant is
 * always the fallback: it was just (re-)read from disk by the
 * caller, so this function only ever swaps the god grant IN, never
 * invents a grant. Returns 1 when god mode is in force, 0 when the
 * standard grant governs. Transitions (off->on, on->off) log the
 * boot line, append the audit event, and SET the statusd key, so
 * god mode is never silent or invisible. */
static int eval_god_mode(void)
{
    char enabled_by[32];
    int marker_on = read_god_marker(enabled_by, sizeof(enabled_by));
    if (!marker_on) {
        if (g_god_mode) {
            g_god_mode = 0;
            log_line("AID god mode off");
            if (audit_append("daemon", "GOD_MODE OFF", "OK",
                             "marker removed", 0) != 0)
                log_line("AID AUDIT FAIL god-mode off event not logged");
            char serr[128];
            if (status_set(GOD_MODE_STATUS_KEY, "off", serr,
                           sizeof(serr)) != 0)
                log_line("AID god mode status key not set: %s", serr);
        }
        return 0;
    }
    char err[256];
    char **god = NULL;
    size_t ngod = 0;
    if (parse_grant_file(g_god_grant_path, &god, &ngod, err,
                         sizeof(err)) != 0) {
        /* A broken god grant degrades to standard, never to "no
         * grant" and never to "everything allowed" (§2.4). */
        log_line("AID god grant invalid, standard grant in force: %s",
                 err);
        if (g_god_mode) {
            g_god_mode = 0;
            if (audit_append("daemon", "GOD_MODE OFF", "OK",
                             "god grant invalid", 0) != 0)
                log_line("AID AUDIT FAIL god-mode off event not logged");
            char serr[128];
            if (status_set(GOD_MODE_STATUS_KEY, "off", serr,
                           sizeof(serr)) != 0)
                log_line("AID god mode status key not set: %s", serr);
        }
        return 0;
    }
    int was_on = g_god_mode;
    free_grant(g_grant, g_ngrant);
    g_grant = god;
    g_ngrant = ngod;
    g_god_mode = 1;
    if (!was_on) {
        /* The D2 boot line (and the reload line): god mode is never
         * silent. */
        log_line("AID god mode active");
        char detail[64];
        snprintf(detail, sizeof(detail), "via=%s",
                 enabled_by[0] ? enabled_by : "unknown");
        if (audit_append("daemon", "GOD_MODE ON", "OK", detail, 0) != 0)
            log_line("AID AUDIT FAIL god-mode on event not logged");
        char serr[128];
        if (status_set(GOD_MODE_STATUS_KEY, "on", serr,
                       sizeof(serr)) != 0)
            log_line("AID god mode status key not set: %s", serr);
    } else {
        log_line("AID god grant loaded (%zu permissions)", ngod);
    }
    return 1;
}

/* Drive the ai.relay state (Phase 2, design §5.2): update the
 * daemon's own view (what STATUS reports) and SET the statusd key
 * the tray reads. The daemon SETs "on" at a relay SESSION start and
 * "idle" at its end (and at boot when the marker exists); it never
 * SETs "off" — the CLI owns that transition, and statusd's default
 * is off. A failed SET is logged, never fatal: the daemon's own
 * view is still correct. */
static void relay_set_state(const char *state)
{
    g_relay = state;
    char serr[128];
    if (status_set(RELAY_STATUS_KEY, state, serr, sizeof(serr)) != 0)
        log_line("AID relay status key not set: %s", serr);
}

/* ------------------------------------------------------------------ */
/* actions                                                             */
/* ------------------------------------------------------------------ */

/* One backend-proposed action. verb is the raw verb; perm is the
 * permission it needs (NULL = unknown verb, always refused). rest is
 * everything after the verb on the line (EXEC's full CLI args — a
 * CLI verb has more than two tokens, and arg1/arg2 cannot hold it). */
struct action {
    char verb[32];
    char arg1[128];
    char arg2[128];
    char rest[LINE_CAP];
    const char *perm;
};

static const char *perm_for_verb(const char *verb)
{
    if (strcmp(verb, "LAUNCH") == 0)
        return "app.launch";
    /* FOCUS rides app.launch: raising a running app is a subset
     * of launching it (appd LAUNCH already raises a running
     * instance), and the deployed grant files name app.launch
     * but no app.focus — a new permission would deny FOCUS on
     * every existing device until its grant migrated. */
    if (strcmp(verb, "FOCUS") == 0)
        return "app.launch";
    if (strcmp(verb, "CLOSE") == 0)
        return "app.close";
    if (strcmp(verb, "LIST") == 0)
        return "app.list";
    if (strcmp(verb, "SET") == 0)
        return "status.set";
    if (strcmp(verb, "UNINSTALL") == 0)
        return "app.uninstall";
    if (strcmp(verb, "INSTALL") == 0)
        return "app.install";
    if (strcmp(verb, "REBOOT") == 0)
        return "system.reboot";
    /* P0: READ is a read-only action (its executor only ever reads,
     * and the ASK loop lets it through without a grant — §1.4.1,
     * "reads need no grant"). EXEC runs `sevyn` CLI verbs only
     * (D5, no raw shell); it is grant-checked like the rest, so
     * under the standard grant (which has no cli.exec) it is
     * refused, and it only runs when a grant names it. */
    if (strcmp(verb, "READ") == 0)
        return "state.read";
    if (strcmp(verb, "EXEC") == 0)
        return "cli.exec";
    /* P1: WRITE replaces a file (bounded, §1.4.3) and UPDATE
     * checks/applies a system update. Both are grant-checked; the
     * standard grant names neither, so under it both are refused —
     * they only run when a grant names them (god mode, P2, names
     * both). No grant is invented here. */
    if (strcmp(verb, "WRITE") == 0 ||
        strcmp(verb, "WRITEAPPEND") == 0)
        return "file.write";
    if (strcmp(verb, "UPDATE") == 0)
        return "system.update";
    /* A1 typed actions: the real permission is per-tier
     * (action.invoke.routine/.sensitive/.destructive) and is
     * checked in the A1 core once the catalog names the action's
     * effective risk; this placeholder only marks the verb known
     * so parse_action accepts it. run_one_action delegates these
     * verbs before its grant check. */
    if (strcmp(verb, "INVOKE") == 0 || strcmp(verb, "STATE") == 0)
        return "action.invoke";
    return NULL;
}

/* Parse one backend action line into an action. Returns 0 on success,
 * -1 on a line that is not an action at all (blank / garbage). */
static int parse_action(const char *line, struct action *a)
{
    memset(a, 0, sizeof(*a));
    char verb[32], arg1[128], arg2[128];
    int n = sscanf(line, "%31s %127s %127s", verb, arg1, arg2);
    if (n < 1)
        return -1;
    snprintf(a->verb, sizeof(a->verb), "%s", verb);
    if (n >= 2)
        snprintf(a->arg1, sizeof(a->arg1), "%s", arg1);
    if (n >= 3)
        snprintf(a->arg2, sizeof(a->arg2), "%s", arg2);
    /* The remainder after the verb (EXEC's full CLI args). Skip the
     * verb token, then the whitespace that follows it. */
    const char *p = line;
    while (*p && *p != ' ' && *p != '\t')
        p++;
    while (*p == ' ' || *p == '\t')
        p++;
    snprintf(a->rest, sizeof(a->rest), "%s", p);
    a->perm = perm_for_verb(verb);
    /* A line that is not a known verb is backend chatter, not an
     * action: ignore it (a backend may print debug output). Only
     * action-shaped lines act — and only known verbs outside the
     * grant are DENIED, never executed. */
    if (!a->perm)
        return -1;
    /* Arity: LAUNCH/FOCUS/CLOSE/UNINSTALL/INSTALL/READ take one
     * arg; SET takes two; LIST/REBOOT take none; EXEC takes the
     * rest of the line (at least one token). A malformed action
     * is not an action. */
    if ((strcmp(verb, "LAUNCH") == 0 || strcmp(verb, "FOCUS") == 0 ||
         strcmp(verb, "CLOSE") == 0 ||
         strcmp(verb, "UNINSTALL") == 0 ||
         strcmp(verb, "INSTALL") == 0 ||
         strcmp(verb, "READ") == 0) &&
        n != 2)
        return -1;
    if (strcmp(verb, "SET") == 0 && n != 3)
        return -1;
    if ((strcmp(verb, "LIST") == 0 || strcmp(verb, "REBOOT") == 0) &&
        n != 1)
        return -1;
    if (strcmp(verb, "EXEC") == 0 && a->rest[0] == '\0')
        return -1;
    /* P1: WRITE takes a path plus content (the rest of the line
     * after the path, with \n escapes). The path token must fit
     * arg1 whole (127 chars) and the content must be non-empty —
     * a WRITE with no content is not an action. */
    if (strcmp(verb, "WRITE") == 0 ||
        strcmp(verb, "WRITEAPPEND") == 0) {
        if (n < 2)
            return -1;
        const char *p = a->rest;
        size_t plen = 0;
        while (p[plen] && p[plen] != ' ' && p[plen] != '\t')
            plen++;
        if (plen == 0 || plen >= sizeof(a->arg1))
            return -1;
        p += plen;
        while (*p == ' ' || *p == '\t')
            p++;
        if (*p == '\0')
            return -1;
    }
    /* P1: UPDATE takes no argument (check) or exactly "apply". */
    if (strcmp(verb, "UPDATE") == 0 &&
        !(n == 1 || (n == 2 && strcmp(arg1, "apply") == 0)))
        return -1;
    /* A1: STATE takes the app id; INVOKE takes app + action +
     * an optional JSON params object (the rest of the line after
     * the action token, kept whole in `rest` for the A1 core to
     * split — JSON may contain spaces). */
    if (strcmp(verb, "STATE") == 0 && n != 2)
        return -1;
    if (strcmp(verb, "INVOKE") == 0 && n < 3)
        return -1;
    return 0;
}

/* READ executor (P0): a read-only action. The backend reads the
 * file itself for its own planning (phase 1 has no return channel
 * from the daemon to the backend); this executor validates the read
 * is inside the bounds and puts it in the audit trail, so every
 * fetch the AI makes is logged. The content is NOT returned to the
 * backend here — the backend already has it.
 *
 * Bounds: absolute path only, under /data/ or /var/lib/sevyn/ (the
 * settings, logs, and app registry), never under the pristine stock
 * bundles, no ".." traversal, regular file only, capped at
 * READ_CAP. Anything outside is refused, never read. */
static int read_path_allowed(const char *path)
{
    if (!path || path[0] != '/')
        return 0;
    if (strstr(path, "..") != NULL)
        return 0;
    if (g_read_root) {
        size_t n = strlen(g_read_root);
        return strncmp(path, g_read_root, n) == 0 && path[n] == '/';
    }
    if (strncmp(path, "/data/", 6) != 0 &&
        strncmp(path, "/var/lib/sevyn/", 15) != 0)
        return 0;
    return 1;
}

static int exec_read(const struct action *a, char *err, size_t errcap)
{
    if (!read_path_allowed(a->arg1)) {
        snprintf(err, errcap, "READ path not allowed: %s", a->arg1);
        return -1;
    }
    struct stat st;
    if (stat(a->arg1, &st) != 0) {
        snprintf(err, errcap, "READ cannot stat %s: %s", a->arg1,
                 strerror(errno));
        return -1;
    }
    if (!S_ISREG(st.st_mode)) {
        snprintf(err, errcap, "READ not a regular file: %s", a->arg1);
        return -1;
    }
    /* Over the per-read cap: refuse, don't truncate (the backend
     * refuses the same way — a truncated prefix would mislead the
     * model into thinking it read the whole file). */
    if (st.st_size > (off_t)READ_CAP) {
        snprintf(err, errcap, "READ file over the 64 KiB cap: %s",
                 a->arg1);
        return -1;
    }
    /* Read (and discard) up to READ_CAP, so the read is real and
     * bounded — a backend cannot claim a read of an unbounded file. */
    FILE *f = fopen(a->arg1, "r");
    if (!f) {
        snprintf(err, errcap, "READ cannot open %s: %s", a->arg1,
                 strerror(errno));
        return -1;
    }
    char *buf = malloc(READ_CAP);
    if (!buf) {
        fclose(f);
        snprintf(err, errcap, "out of memory");
        return -1;
    }
    size_t n = fread(buf, 1, READ_CAP, f);
    free(buf);
    fclose(f);
    snprintf(err, errcap, "%zu bytes", n);
    return 0;
}

/* WRITE executor (P1, §1.4.3): replaces a file's content. Bounds:
 * absolute path only, under /data/ or /var/lib/sevyn/ (or the
 * test-only SEVYN_AI_WRITE_ROOT), never under the pristine stock
 * bundles, no ".." traversal. The previous copy is kept as
 * <path>.sevyn-bak so a bad AI write is one rename from undo, and
 * the file's mode is preserved (a 0600 file must not come back
 * 0644). A file the backend could not have fully read is not
 * replaced: the existing file must fit the READ cap. Content rides
 * the action line with \n escapes (one line); the wire content is
 * therefore bounded by LINE_CAP. Every write is logged with the
 * full path. */
static int write_path_allowed(const char *path)
{
    if (!path || path[0] != '/')
        return 0;
    if (strstr(path, "..") != NULL)
        return 0;
    /* Pristine first: it holds even if the roots below are ever
     * widened (design §3.5). */
    if (strncmp(path, PRISTINE_PREFIX,
                sizeof(PRISTINE_PREFIX) - 1) == 0)
        return 0;
    if (g_write_root) {
        size_t n = strlen(g_write_root);
        return strncmp(path, g_write_root, n) == 0 && path[n] == '/';
    }
    if (strncmp(path, "/data/", 6) != 0 &&
        strncmp(path, "/var/lib/sevyn/", 15) != 0)
        return 0;
    return 1;
}

/* The app-build workspace: the one tree WRITE may create parent
 * directories under. Production: /data/ai/apps/. Under the
 * test-only write root it is <root>/ai/apps/ (same relative shape),
 * so the host tests can exercise it. */
static int under_app_workspace(const char *path)
{
    char prefix[192];
    const char *root = g_write_root;
    int n;
    if (root && *root) {
        size_t rn = strlen(root);
        if (rn > 0 && root[rn - 1] == '/')
            n = snprintf(prefix, sizeof(prefix), "%sai/apps/", root);
        else
            n = snprintf(prefix, sizeof(prefix), "%s/ai/apps/", root);
    } else {
        n = snprintf(prefix, sizeof(prefix), "/data/ai/apps/");
    }
    if (n < 0 || (size_t)n >= sizeof(prefix))
        return 0;
    return strncmp(path, prefix, (size_t)n) == 0;
}

/* mkdir -p for a directory path (0755): create every missing
 * component. Returns 0 when the path is a directory afterwards.
 * A non-directory in the way fails. */
static int mkdir_p(const char *path)
{
    char tmp[160];
    size_t n = strlen(path);
    struct stat st;
    if (n == 0 || n >= sizeof(tmp))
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
    return (stat(tmp, &st) == 0 && S_ISDIR(st.st_mode)) ? 0 : -1;
}

/* Decode the wire content: \n -> newline, \t -> tab, \\ ->
 * backslash; any other \x stays literal (backslash + char).
 * Returns malloc'd text. */
static char *unescape_write_content(const char *wire)
{
    size_t n = strlen(wire);
    char *out = malloc(n + 1);
    if (!out)
        return NULL;
    size_t w = 0;
    for (size_t i = 0; i < n; i++) {
        if (wire[i] == '\\' && i + 1 < n) {
            char c = wire[i + 1];
            if (c == 'n') {
                out[w++] = '\n';
                i++;
            } else if (c == 't') {
                out[w++] = '\t';
                i++;
            } else if (c == '\\') {
                out[w++] = '\\';
                i++;
            } else {
                out[w++] = wire[i];
            }
        } else {
            out[w++] = wire[i];
        }
    }
    out[w] = '\0';
    return out;
}

/* Copy a file byte-exact (the .sevyn-bak must be a true copy, even
 * for a binary file — write_file_atomic is a C-string writer and
 * would stop at the first NUL). tmp + rename, like the atomic
 * writer. Returns 0 on success, -1 on failure. */
static int copy_file_exact(const char *src, const char *dst)
{
    /* The tmp name is built by hand, not snprintf: dst is an
     * unbounded pointer to the compiler, and a "%s.tmp" snprintf
     * would warn (and could truncate a long path). The length
     * check makes the copy provably safe. */
    char tmp[4096];
    size_t dlen = strlen(dst);
    if (dlen + 5 > sizeof(tmp))
        return -1;
    memcpy(tmp, dst, dlen);
    memcpy(tmp + dlen, ".tmp", 5);
    FILE *in = fopen(src, "rb");
    if (!in)
        return -1;
    FILE *out = fopen(tmp, "wb");
    if (!out) {
        fclose(in);
        return -1;
    }
    char buf[8192];
    size_t n;
    int rc = 0;
    while ((n = fread(buf, 1, sizeof(buf), in)) > 0) {
        if (fwrite(buf, 1, n, out) != n) {
            rc = -1;
            break;
        }
    }
    if (ferror(in))
        rc = -1;
    if (fclose(out) != 0)
        rc = -1;
    fclose(in);
    if (rc != 0) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, dst) != 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

static int exec_write(const struct action *a, char *err, size_t errcap)
{
    /* WRITEAPPEND appends one chunk instead of replacing: a source
     * file longer than one action line (~1900 bytes) is written as
     * a first WRITE chunk plus WRITEAPPEND chunks. Same bounds,
     * same permission, same 64 KiB total cap. */
    int append = strcmp(a->verb, "WRITEAPPEND") == 0;
    const char *path = a->arg1;
    if (!write_path_allowed(path)) {
        snprintf(err, errcap, "WRITE path not allowed: %s", path);
        return -1;
    }
    /* Content is the rest of the line after the path token. */
    const char *p = a->rest;
    while (*p && *p != ' ' && *p != '\t')
        p++;
    while (*p == ' ' || *p == '\t')
        p++;
    char *content = unescape_write_content(p);
    if (!content) {
        snprintf(err, errcap, "out of memory");
        return -1;
    }
    struct stat st;
    int exists = (stat(path, &st) == 0);
    mode_t old_mode = 0;
    if (exists) {
        if (!S_ISREG(st.st_mode)) {
            free(content);
            snprintf(err, errcap, "WRITE not a regular file: %s",
                     path);
            return -1;
        }
        /* Refuse to replace a file the backend could not have
         * fully read — replacing it would destroy content the
         * model never saw. */
        if (st.st_size > (off_t)WRITE_EXISTING_CAP ||
            (append &&
             st.st_size + (off_t)strlen(content) >
                 (off_t)WRITE_EXISTING_CAP)) {
            free(content);
            snprintf(err, errcap,
                     "WRITE file over the 64 KiB cap: %s", path);
            return -1;
        }
        old_mode = st.st_mode & 07777;
        /* Keep the previous copy next to the file, so a bad write
         * is one rename from undo (§1.4.3 — a requirement, not a
         * nice-to-have). The path is an action token (127 chars),
         * so the .sevyn-bak name fits in 160 with room. */
        char bak[160];
        snprintf(bak, sizeof(bak), "%s.sevyn-bak", path);
        struct stat bst;
        /* Append chunks keep the ORIGINAL backup: only the first
         * write of a sequence creates .sevyn-bak. */
        if ((!append || stat(bak, &bst) != 0) &&
            copy_file_exact(path, bak) != 0) {
            free(content);
            snprintf(err, errcap, "WRITE cannot back up %s: %s",
                     path, strerror(errno));
            return -1;
        }
    } else {
        /* A new file: the parent directory must already exist —
         * except under the app-build workspace, where the missing
         * parent chain is a new app's source dir and is created.
         * Everywhere else a missing parent is still a refusal, and
         * a non-directory in the way is never replaced. The path
         * is an action token (127 chars), so the parent fits
         * in 128. */
        char parent[128];
        snprintf(parent, sizeof(parent), "%s", path);
        char *slash = strrchr(parent, '/');
        if (!slash || slash == parent) {
            free(content);
            snprintf(err, errcap, "WRITE bad parent for %s", path);
            return -1;
        }
        *slash = '\0';
        struct stat pst;
        if (stat(parent, &pst) != 0 || !S_ISDIR(pst.st_mode)) {
            if (stat(parent, &pst) != 0 &&
                under_app_workspace(path) &&
                mkdir_p(parent) == 0 &&
                stat(parent, &pst) == 0 && S_ISDIR(pst.st_mode)) {
                log_line("AID WRITE mkdir %s (app workspace)", parent);
            } else {
                free(content);
                snprintf(err, errcap,
                         "WRITE parent directory missing: %s", parent);
                return -1;
            }
        }
    }
    if (append && exists) {
        FILE *af = fopen(path, "a");
        if (!af || fputs(content, af) == EOF ||
            fclose(af) != 0) {
            if (af)
                fclose(af);
            free(content);
            snprintf(err, errcap, "WRITE cannot append %s: %s",
                     path, strerror(errno));
            return -1;
        }
    } else if (write_file_atomic(path, content) != 0) {
        free(content);
        snprintf(err, errcap, "WRITE cannot write %s: %s", path,
                 strerror(errno));
        return -1;
    }
    /* Preserve the mode a sensitive file had (0600 stays 0600). */
    if (exists)
        (void)!chmod(path, old_mode);
    size_t nbytes = strlen(content);
    free(content);
    if (exists)
        log_line("AID WRITE %s (%zu bytes, backup %s.sevyn-bak)",
                 path, nbytes, path);
    else
        log_line("AID WRITE %s (%zu bytes, new file)", path, nbytes);
    snprintf(err, errcap, "%zu bytes written", nbytes);
    return 0;
}

/* EXEC executor (P0): runs `sevyn` CLI verbs only, never a bare
 * shell (D5). The args are split on whitespace (no quote handling
 * — the backend emits simple verb tokens) and exec'd directly.
 * The child's stdout+stderr tail is captured into the RESULT
 * detail (the model re-plans from the real output, success lines
 * and error lines alike). A 30 s deadline bounds a hung CLI verb
 * so one EXEC cannot stall the daemon; build verbs get 180 s. */
/* Append to a capture buffer keeping the TAIL: a build's error
 * is its last lines, not its first. Returns the new length. */
static size_t capture_tail(char *out, size_t out_cap, size_t olen,
                           const char *data, size_t n)
{
    if (out_cap < 2)
        return 0;
    if (n >= out_cap - 1) {
        memcpy(out, data + n - (out_cap - 1), out_cap - 1);
        out[out_cap - 1] = '\0';
        return out_cap - 1;
    }
    if (olen + n >= out_cap) {
        size_t drop = olen + n - (out_cap - 1);
        memmove(out, out + drop, olen - drop);
        olen -= drop;
    }
    memcpy(out + olen, data, n);
    olen += n;
    out[olen] = '\0';
    return olen;
}

/* Run a `sevyn` CLI argv: fork, execv, wait up to timeout_s. When
 * out is non-NULL, the child's stdout is captured into it (up to
 * out_cap-1 bytes, NUL-terminated, first line kept whole); otherwise
 * stdout goes to /dev/null. Returns 0 on exit 0, -1 with reason in
 * err. A timeout kills the child and is a failure — except the
 * UPDATE apply path, which does not use this helper (it requests
 * the apply and detaches). Shared by EXEC and UPDATE check. */
static int run_cli_argv(char *const argv[], int timeout_s, char *out,
                        size_t out_cap, int merge_stderr, char *err,
                        size_t errcap)
{
    int out_pipe[2] = { -1, -1 };
    if (out && pipe(out_pipe) != 0) {
        snprintf(err, errcap, "cannot create pipe: %s",
                 strerror(errno));
        return -1;
    }
    pid_t pid = fork();
    if (pid < 0) {
        if (out) {
            close(out_pipe[0]);
            close(out_pipe[1]);
        }
        snprintf(err, errcap, "fork failed: %s", strerror(errno));
        return -1;
    }
    if (pid == 0) {
        if (out) {
            /* Captured run: stdout goes to the pipe. EXEC also
             * merges stderr (merge_stderr) — the real failure
             * reason lives there, and discarding it left the
             * model with a bare "sevyn exited 1" to invent an
             * excuse around. UPDATE check keeps stderr on the
             * daemon's stderr so a failing check is visible in
             * the log. */
            close(out_pipe[0]);
            dup2(out_pipe[1], STDOUT_FILENO);
            if (merge_stderr)
                dup2(out_pipe[1], STDERR_FILENO);
            close(out_pipe[1]);
        } else {
            /* EXEC: stdout and stderr are both discarded. */
            int nullfd = open("/dev/null", O_RDWR);
            if (nullfd >= 0) {
                dup2(nullfd, STDOUT_FILENO);
                dup2(nullfd, STDERR_FILENO);
            }
        }
        execv(g_cli_path, argv);
        _exit(127);
    }
    if (out)
        close(out_pipe[1]);
    /* Bounded wait: a CLI verb that does not finish in timeout_s
     * is killed, so one action cannot stall the daemon. */
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += timeout_s;
    int status = 0;
    size_t olen = 0;
    if (out)
        out[0] = '\0';
    for (;;) {
        pid_t w = waitpid(pid, &status, WNOHANG);
        if (w == pid)
            break;
        if (w < 0 && errno != EINTR) {
            snprintf(err, errcap, "waitpid failed: %s",
                     strerror(errno));
            if (out)
                close(out_pipe[0]);
            return -1;
        }
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        if (now.tv_sec > deadline.tv_sec ||
            (now.tv_sec == deadline.tv_sec &&
             now.tv_nsec >= deadline.tv_nsec)) {
            kill(pid, SIGKILL);
            while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
            }
            if (out)
                close(out_pipe[0]);
            snprintf(err, errcap, "CLI verb timed out");
            return -1;
        }
        /* Drain captured stdout while waiting, so a chatty child
         * cannot block on a full pipe. */
        if (out) {
            struct pollfd pfd = { .fd = out_pipe[0], .events = POLLIN };
            if (poll(&pfd, 1, 0) > 0 && (pfd.revents & POLLIN)) {
                char tmp[1024];
                ssize_t r = read(out_pipe[0], tmp, sizeof(tmp));
                if (r > 0)
                    olen = capture_tail(out, out_cap, olen, tmp,
                                        (size_t)r);
            }
        }
        struct timespec nap = { .tv_sec = 0, .tv_nsec = 50 * 1000000 };
        nanosleep(&nap, NULL);
    }
    /* Drain whatever is left after exit (the child is done, so
     * this cannot block: the pipe is empty or at EOF). */
    if (out) {
        for (;;) {
            char tmp[1024];
            ssize_t r = read(out_pipe[0], tmp, sizeof(tmp));
            if (r <= 0)
                break;
            olen = capture_tail(out, out_cap, olen, tmp, (size_t)r);
        }
        close(out_pipe[0]);
    }
    if (WIFEXITED(status) && WEXITSTATUS(status) == 0)
        return 0;
    if (WIFEXITED(status)) {
        snprintf(err, errcap, "sevyn exited %d", WEXITSTATUS(status));
        return -1;
    }
    snprintf(err, errcap, "sevyn did not exit cleanly");
    return -1;
}

/* EXEC self-deadlock guard (GF65 2026-12-20): `EXEC agent actions`
 * forked `sevyn agent actions`, which connects back to this daemon
 * and waits for a reply the single-threaded loop cannot send while
 * it waits for the child — 30 s EXEC kill, every time. Agent verbs
 * that proxy to this daemon run in-process instead; consent/grant
 * changes are refused (shell-only, never backend self-consent);
 * poll/result/dry-run are local CLI work and keep the fork path. */
struct exec_capture {
    char *buf;
    size_t cap;
    size_t len;
    int saw_err;
};

static void exec_capture_reply(void *ctx, const char *line)
{
    struct exec_capture *c = (struct exec_capture *)ctx;
    if (strncmp(line, "ERR ", 4) == 0)
        c->saw_err = 1;
    size_t n = strlen(line);
    if (c->len + 1 >= c->cap)
        return;
    size_t room = c->cap - c->len - 1;
    if (n > room)
        n = room;
    memcpy(c->buf + c->len, line, n);
    c->len += n;
    c->buf[c->len] = '\0';
}

/* Returns 1 when the EXEC was handled in-process (err = detail,
 * rc via return of *ok), 0 to fork the CLI as usual. */
static int exec_agent_in_process(char **argv, int nargs, char *err,
                                 size_t errcap, int *ok)
{
    *ok = 0;
    if (nargs >= 2 && strcmp(argv[1], "ai") == 0) {
        /* sevyn ai list/select/status/ask proxy back to this
         * daemon (ask would recurse a session); key/relay are
         * local file work and keep the fork path. */
        if (nargs >= 3 &&
            (strcmp(argv[2], "list") == 0 ||
             strcmp(argv[2], "select") == 0 ||
             strcmp(argv[2], "status") == 0 ||
             strcmp(argv[2], "ask") == 0 ||
             strcmp(argv[2], "reload") == 0)) {
            snprintf(err, errcap,
                     "sevyn ai %s proxies to the AI daemon and "
                     "cannot run via EXEC (self-deadlock); use the "
                     "direct daemon verb or Terminal",
                     argv[2]);
            return 1;
        }
        return 0;
    }
    if (nargs < 3 || strcmp(argv[1], "agent") != 0)
        return 0;
    const char *verb = argv[2];
    if (strcmp(verb, "poll") == 0 || strcmp(verb, "result") == 0 ||
        strcmp(verb, "help") == 0)
        return 0;
    for (int i = 3; i < nargs; i++)
        if (strcmp(argv[i], "--dry-run") == 0)
            return 0;
    if (strcmp(verb, "memory") == 0 && nargs >= 4 &&
        (strcmp(argv[3], "enable") == 0 ||
         strcmp(argv[3], "disable") == 0 ||
         strcmp(argv[3], "delete") == 0)) {
        snprintf(err, errcap,
                 "agent memory %s is shell-only: memory opt-in is "
                 "the user's call in Settings, never via EXEC",
                 argv[3]);
        return 1;
    }
    if (strcmp(verb, "consent") == 0 || strcmp(verb, "grant") == 0) {
        snprintf(err, errcap,
                 "agent %s is shell-only: consent and grants are "
                 "answered by the user in the shell, never via EXEC",
                 verb);
        return 1;
    }
    const char *daemon_verb = NULL;
    if (strcmp(verb, "actions") == 0) daemon_verb = "ACTIONS";
    else if (strcmp(verb, "invoke") == 0) daemon_verb = "INVOKE";
    else if (strcmp(verb, "state") == 0) daemon_verb = "STATE";
    else if (strcmp(verb, "pending") == 0) daemon_verb = "PENDING";
    else if (strcmp(verb, "grants") == 0) daemon_verb = "GRANTS";
    else if (strcmp(verb, "receipts") == 0) daemon_verb = "RECEIPTS";
    else if (strcmp(verb, "memory") == 0) daemon_verb = "MEMORY";
    if (!daemon_verb)
        return 0;
    /* Rebuild the daemon arg tail. INVOKE drops --params (the JSON
     * follows it, possibly space-split by the EXEC tokenizer). */
    char arg[8192] = "";
    size_t w = 0;
    for (int i = 3; i < nargs; i++) {
        if (strcmp(argv[i], "--params") == 0)
            continue;
        int n = snprintf(arg + w, sizeof(arg) - w, "%s%s",
                         w ? " " : "", argv[i]);
        if (n < 0 || (size_t)n >= sizeof(arg) - w) {
            snprintf(err, errcap, "agent %s arguments too long", verb);
            return 1;
        }
        w += (size_t)n;
    }
    if (strcmp(verb, "invoke") == 0 && nargs == 5) {
        /* sevyn agent invoke <app> <action> with no --params. */
        int n = snprintf(arg + w, sizeof(arg) - w, " {}");
        if (n > 0)
            w += (size_t)n;
    }
    char captured[8192] = "";
    struct exec_capture cap = { captured, sizeof(captured), 0, 0 };
    if (!a1_run_verb(daemon_verb, w ? arg : NULL,
                     exec_capture_reply, &cap, 0)) {
        snprintf(err, errcap, "agent %s not handled by the daemon",
                 verb);
        return 1;
    }
    /* Flatten to one line for the RESULT detail. */
    size_t o = 0;
    int last_space = 1;
    for (size_t i = 0; captured[i] && o + 1 < errcap; i++) {
        unsigned char ch = (unsigned char)captured[i];
        if (ch < 0x20 || ch == 0x7f) {
            if (!last_space)
                err[o++] = ' ';
            last_space = 1;
        } else {
            err[o++] = (char)ch;
            last_space = (ch == ' ');
        }
    }
    while (o > 0 && err[o - 1] == ' ')
        o--;
    err[o] = '\0';
    if (!err[0])
        snprintf(err, errcap, "ok");
    *ok = !cap.saw_err;
    return 1;
}

static int exec_cli(const struct action *a, char *err, size_t errcap)
{
    char *argv[34];
    char args[LINE_CAP];
    snprintf(args, sizeof(args), "%s", a->rest);
    int nargs = 0;
    argv[nargs++] = (char *)g_cli_path;
    char *save = NULL;
    for (char *tok = strtok_r(args, " \t", &save); tok && nargs < 33;
         tok = strtok_r(NULL, " \t", &save))
        argv[nargs++] = tok;
    argv[nargs] = NULL;
    if (nargs < 2) {
        snprintf(err, errcap, "EXEC needs a CLI verb");
        return -1;
    }
    {
        int in_ok = 0;
        if (exec_agent_in_process(argv, nargs, err, errcap, &in_ok))
            return in_ok ? 0 : -1;
    }
    /* Build verbs get the long bound (see EXEC_BUILD_TIMEOUT_S);
     * watch verbs (app dev, shell component dev) never return by
     * design and stay on the short bound — the prompt steers the
     * model to apply, not dev. */
    int timeout_s = exec_timeout_s(0);
    if (nargs >= 3 && strcmp(argv[1], "app") == 0 &&
        (strcmp(argv[2], "build") == 0 ||
         strcmp(argv[2], "apply") == 0 ||
         strcmp(argv[2], "sign") == 0 ||
         strcmp(argv[2], "keygen") == 0))
        timeout_s = exec_timeout_s(1);
    if (nargs >= 4 && strcmp(argv[1], "shell") == 0 &&
        strcmp(argv[2], "component") == 0 &&
        (strcmp(argv[3], "apply") == 0 ||
         strcmp(argv[3], "build") == 0 ||
         strcmp(argv[3], "create") == 0))
        timeout_s = exec_timeout_s(1);
    if (nargs >= 3 && strcmp(argv[1], "flash") == 0 &&
        (strcmp(argv[2], "auto-flash") == 0 ||
         strcmp(argv[2], "auto-restore") == 0))
        timeout_s = exec_timeout_s(2);
    /* Capture stdout+stderr (tail): the RESULT detail is what the
     * model re-plans from, so it must carry the verb's real
     * output — "installed=1 enabled=1" on success, the actual
     * error line on failure — never a bare exit code. */
    char captured[4096];
    char run_err[256];
    int rc = run_cli_argv(argv, timeout_s, captured,
                          sizeof(captured), 1, run_err,
                          sizeof(run_err));
    /* Flatten to one line, trimmed, tail-first within errcap. */
    char flat[4096];
    size_t w = 0;
    int last_space = 1;
    for (size_t i = 0; captured[i] && w + 1 < sizeof(flat); i++) {
        unsigned char c = (unsigned char)captured[i];
        if (c < 0x20 || c == 0x7f) {
            if (!last_space)
                flat[w++] = ' ';
            last_space = 1;
        } else {
            flat[w++] = (char)c;
            last_space = (c == ' ');
        }
    }
    while (w > 0 && flat[w - 1] == ' ')
        w--;
    flat[w] = '\0';
    const char *detail = flat;
    if (rc == 0) {
        if (flat[0])
            snprintf(err, errcap, "%s", detail);
        else
            snprintf(err, errcap, "ok");
        return 0;
    }
    if (flat[0]) {
        /* Keep the tail: the last error line is the reason. */
        size_t room = errcap > 64 ? errcap - 64 : errcap;
        if (strlen(detail) > room)
            detail += strlen(detail) - room;
        snprintf(err, errcap, "%s: %s", run_err, detail);
    } else {
        snprintf(err, errcap, "%s", run_err);
    }
    return -1;
}

/* UPDATE executor (P1): check/apply via the existing updater
 * (`sevyn update check` / `apply`), never a new ad-hoc path. The
 * apply still verifies signatures against the existing trust
 * anchors (the updater's job, not this executor's).
 *
 * UPDATE (check) runs the check and reports the result — the
 * captured output is the detail, so a session backend learns
 * whether an update is available.
 *
 * UPDATE apply requests the apply and detaches: the CLI child
 * downloads and the device reboots when it lands, so the daemon
 * only waits long enough to catch an immediate failure (a missing
 * update, a bad CLI path). A child still running after that window
 * is a requested apply, not a failure — killing it would be worse
 * than letting the updater finish, and the reboot reaps it. */
static int exec_update(const struct action *a, char *err, size_t errcap)
{
    if (a->arg1[0] == '\0') {
        char *argv[] = { (char *)g_cli_path, "update", "check", NULL };
        char out[512];
        if (run_cli_argv(argv, UPDATE_CHECK_TIMEOUT_S, out,
                         sizeof(out), 0, err, errcap) != 0)
            return -1;
        /* The check's output is the result the backend acts on:
         * keep the first line, trimmed, as the detail. */
        char *nl = strchr(out, '\n');
        if (nl)
            *nl = '\0';
        size_t n = strlen(out);
        while (n > 0 && (out[n - 1] == ' ' || out[n - 1] == '\r' ||
                         out[n - 1] == '\t'))
            out[--n] = '\0';
        if (out[0] == '\0')
            snprintf(err, errcap, "update check ok");
        else
            snprintf(err, errcap, "%s", out);
        log_line("AID UPDATE check: %s", err);
        return 0;
    }
    /* apply */
    char *argv[] = { (char *)g_cli_path, "update", "apply", NULL };
    pid_t pid = fork();
    if (pid < 0) {
        snprintf(err, errcap, "fork failed: %s", strerror(errno));
        return -1;
    }
    if (pid == 0) {
        int nullfd = open("/dev/null", O_RDWR);
        if (nullfd >= 0) {
            dup2(nullfd, STDOUT_FILENO);
            dup2(nullfd, STDERR_FILENO);
        }
        execv(g_cli_path, argv);
        _exit(127);
    }
    /* Brief window: catch an immediate failure (bad CLI path, no
     * update available — the CLI exits fast). A child still running
     * after it is genuinely applying; detach and report requested. */
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += UPDATE_APPLY_WAIT_S;
    for (;;) {
        int status = 0;
        pid_t w = waitpid(pid, &status, WNOHANG);
        if (w == pid) {
            if (WIFEXITED(status) && WEXITSTATUS(status) == 0) {
                snprintf(err, errcap, "update applied");
                log_line("AID UPDATE apply: finished (exit 0)");
                return 0;
            }
            if (WIFEXITED(status)) {
                snprintf(err, errcap, "sevyn exited %d",
                         WEXITSTATUS(status));
                return -1;
            }
            snprintf(err, errcap, "sevyn did not exit cleanly");
            return -1;
        }
        if (w < 0 && errno != EINTR) {
            snprintf(err, errcap, "waitpid failed: %s",
                     strerror(errno));
            return -1;
        }
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        if (now.tv_sec > deadline.tv_sec ||
            (now.tv_sec == deadline.tv_sec &&
             now.tv_nsec >= deadline.tv_nsec)) {
            /* Still running: the apply is proceeding. Detach —
             * the device reboots when it lands, which reaps the
             * child; the daemon must not kill it mid-download. */
            log_line("AID UPDATE apply requested");
            snprintf(err, errcap, "update apply requested");
            return 0;
        }
        struct timespec nap = { .tv_sec = 0, .tv_nsec = 50 * 1000000 };
        nanosleep(&nap, NULL);
    }
}

/* INSTALL executor (P2, §2.2): the existing .sevyn bundle install
 * path — appd runs the loader's install on the bundle path. A
 * bundle that would replace or become a system app still needs its
 * signature (the loader's job, not this executor's); god mode does
 * not waive it. The path is an action token (127 chars). */
static int exec_install(const struct action *a, char *err, size_t errcap)
{
    char verb_line[LINE_CAP];
    snprintf(verb_line, sizeof(verb_line), "INSTALL %s", a->arg1);
    int rc = appd_call(verb_line, err, errcap);
    if (rc == 0)
        log_line("AID INSTALL %s", a->arg1);
    return rc;
}

/* Protected apps (design §3.3): shell + terminal can never be
 * uninstalled, in god mode or any other mode — the Terminal is the
 * recovery path. The guard lives HERE, in the executor, not in the
 * grant, so no grant file can waive it. (The loader refuses them
 * too, from the registry's protected flag; this is the daemon's own
 * guard, and the one the harness asserts on.) */
static int app_is_protected(const char *id)
{
    return strcmp(id, "shell") == 0 || strcmp(id, "terminal") == 0;
}

/* UNINSTALL executor (P2, §2.2): the existing registry removal
 * path through appd. Returns -2 (policy refusal) for a protected
 * app — run_one_action counts that as a denial with a distinct
 * "protected app" log line, not an executor failure. */
static int exec_uninstall(const struct action *a, char *err,
                          size_t errcap)
{
    if (app_is_protected(a->arg1)) {
        snprintf(err, errcap, "protected app");
        return -2;
    }
    char verb_line[LINE_CAP];
    snprintf(verb_line, sizeof(verb_line), "UNINSTALL %s", a->arg1);
    int rc = appd_call(verb_line, err, errcap);
    if (rc == 0)
        log_line("AID UNINSTALL %s", a->arg1);
    return rc;
}

/* REBOOT executor (P2, §2.2): the existing safe reboot path —
 * `sevyn reboot` asks statusd, which signals init for the clean
 * teardown. The CLI prints "reboot requested" and exits 0 once the
 * request is sent; the device goes down a second later, so the
 * daemon's reply (OK, allowed=1) lands before the reboot. Never a
 * raw reboot() call from the daemon, never a new mechanism. */
static int exec_reboot(const struct action *a, char *err, size_t errcap)
{
    (void)a;
    char *argv[] = { (char *)g_cli_path, "reboot", NULL };
    if (run_cli_argv(argv, REBOOT_TIMEOUT_S, NULL, 0, 0, err, errcap) != 0)
        return -1;
    log_line("AID REBOOT requested");
    snprintf(err, errcap, "reboot requested");
    return 0;
}

/* Execute one granted action. Returns 0 on success, -1 with reason
 * in err, -2 when the action is refused by a policy guard that lives
 * in the executor (the protected-apps guard below) — run_one_action
 * counts -2 as a denial with a distinct log line, not a failure.
 * INSTALL/UNINSTALL/REBOOT (P2) run only when a grant names them
 * (god mode); under the standard grant they never reach here. */
static int execute_action(const struct action *a, char *err,
                          size_t errcap)
{
    char verb_line[LINE_CAP];
    if (strcmp(a->verb, "LAUNCH") == 0) {
        snprintf(verb_line, sizeof(verb_line), "LAUNCH %s", a->arg1);
        return appd_call(verb_line, err, errcap);
    }
    /* FOCUS: appd broadcasts EVENT FOCUS to the most recent
     * instance; the host remaps (raise) and its off-screen
     * self-heal centers the window on the primary if the remap
     * landed off-screen. A not-running app is appd's ERR. */
    if (strcmp(a->verb, "FOCUS") == 0) {
        snprintf(verb_line, sizeof(verb_line), "FOCUS %s", a->arg1);
        return appd_call(verb_line, err, errcap);
    }
    if (strcmp(a->verb, "CLOSE") == 0) {
        snprintf(verb_line, sizeof(verb_line), "CLOSE %s", a->arg1);
        return appd_call(verb_line, err, errcap);
    }
    if (strcmp(a->verb, "LIST") == 0) {
        int count = appd_list_count(err, errcap);
        if (count < 0)
            return -1;
        snprintf(err, errcap, "%d apps", count);
        return 0;
    }
    if (strcmp(a->verb, "SET") == 0)
        return status_set(a->arg1, a->arg2, err, errcap);
    if (strcmp(a->verb, "READ") == 0)
        return exec_read(a, err, errcap);
    if (strcmp(a->verb, "EXEC") == 0)
        return exec_cli(a, err, errcap);
    /* P1: WRITE replaces a file (bounded, §1.4.3) and UPDATE
     * checks/applies a system update via the existing updater. */
    if (strcmp(a->verb, "WRITE") == 0 ||
        strcmp(a->verb, "WRITEAPPEND") == 0)
        return exec_write(a, err, errcap);
    if (strcmp(a->verb, "UPDATE") == 0)
        return exec_update(a, err, errcap);
    /* P2: INSTALL / UNINSTALL / REBOOT — the god-mode executors
     * (§2.2). Each is wired to an existing system path, never a new
     * ad-hoc one: INSTALL/UNINSTALL go through appd (which runs
     * the loader's install/uninstall), REBOOT runs `sevyn reboot`
     * (statusd asks init; the device goes down a second later). */
    if (strcmp(a->verb, "INSTALL") == 0)
        return exec_install(a, err, errcap);
    if (strcmp(a->verb, "UNINSTALL") == 0)
        return exec_uninstall(a, err, errcap);
    if (strcmp(a->verb, "REBOOT") == 0)
        return exec_reboot(a, err, errcap);
    snprintf(err, errcap, "no executor for %s", a->verb);
    return -1;
}

/* Run one action: the permission boundary lives here and nowhere
 * else — a grant-check and an executor call, with the log. Returns
 * 1 when the action ran (allowed), 0 when it was refused by the
 * grant (denied), -1 when the executor failed, -3 when the device
 * is locked (P5: the action never runs). The detail (the
 * executor's result, or the refusal reason) lands in `detail` so
 * a session backend can see what happened and re-plan. READ is the
 * exception: reads change nothing, so they need no grant (§1.4.1)
 * — the executor still bounds and logs the read. The ASK loop and
 * the SESSION loop both call this, so a grant decision is made in
 * exactly one place. Every outcome is appended to the audit log
 * (§2.5); the log is probed BEFORE anything runs, so a broken log
 * refuses the action instead of letting it run unlogged
 * (fail-closed). An executor policy refusal (-2, the protected-apps
 * guard) counts as a denial with its own log line, not a failure.
 * via_relay (Phase 2) marks relay-driven actions in the audit log
 * — it changes the marking only, never the grant decision. A lock
 * refusal (P5) returns -3 with detail "device locked": the action
 * never runs, and the callers abort the turn on it. */
static int lock_is_locked(void);

static int run_one_action(const struct action *a, char *detail,
                          size_t detail_cap, int via_relay)
{
    char action_line[LINE_CAP];
    if (strcmp(a->verb, "EXEC") == 0)
        /* The rest is bounded by the action line (2048); the
         * precision keeps the log line inside it. */
        snprintf(action_line, sizeof(action_line), "EXEC %.2042s",
                 a->rest);
    else if (a->arg2[0])
        snprintf(action_line, sizeof(action_line), "%s %s %s", a->verb,
                 a->arg1, a->arg2);
    else if (a->arg1[0])
        snprintf(action_line, sizeof(action_line), "%s %s", a->verb,
                 a->arg1);
    else
        snprintf(action_line, sizeof(action_line), "%s", a->verb);
    /* Lock gate (P5): an action never runs while the device is
     * locked — checked before the grant and before the audit
     * probe, so a locked device always reports "device locked"
     * (never a grant denial or an audit failure). Returns -3
     * with detail "device locked": the callers abort the turn
     * on it, they never retry or queue the action for after
     * unlock. The refusal is audited as a denial (best-effort:
     * a broken audit log must not block a refusal). */
    if (lock_is_locked() == 1) {
        log_line("AID LOCKED %s %s refused: device locked",
                 g_selected, action_line);
        if (audit_probe() == 0)
            audit_append(g_selected, action_line, "DENIED",
                         "device locked", via_relay);
        snprintf(detail, detail_cap, "device locked");
        return -3;
    }
    /* Fail-closed audit (§2.5): the action does not run — and a
     * denial is not even decided — unless the audit log is
     * writable. The probe opens (and creates) the log without
     * writing a line; the appends below record the outcome. */
    if (audit_probe() != 0) {
        log_line("AID AUDIT FAIL %s %s: audit log unavailable",
                 g_selected, action_line);
        snprintf(detail, detail_cap, "audit log unavailable");
        return -1;
    }
    /* A1 typed actions: INVOKE/STATE run through the A1 core
     * (catalog, floors, per-tier grant, consent, routing,
     * receipt). The lock gate and the fail-closed audit probe
     * above already applied; the core writes its own audit line
     * (app/action/risk/consent, never params) and receipt.
     * Outcome 2 = consent_required: the step is parked for the
     * shell, nothing ran — callers count it as denied and the
     * session loop answers OBSERVE instead of RESULT. */
    if (strcmp(a->verb, "INVOKE") == 0 ||
        strcmp(a->verb, "STATE") == 0)
        return a1_run_action(a, detail, detail_cap, via_relay);
    if (strcmp(a->verb, "READ") != 0 &&
        (!a->perm || !grant_has(a->perm))) {
        log_line("AID DENIED %s %s (%s)", g_selected, action_line,
                 a->perm ? a->perm : "unknown action");
        if (audit_append(g_selected, action_line, "DENIED",
                         a->perm ? a->perm : "unknown action",
                         via_relay) != 0)
            log_line("AID AUDIT FAIL %s %s: denial not logged",
                     g_selected, action_line);
        snprintf(detail, detail_cap, "%s",
                 a->perm ? a->perm : "unknown action");
        return 0;
    }
    char xerr[1024];
    int xrc = execute_action(a, xerr, sizeof(xerr));
    if (xrc == 0) {
        log_line("AID ALLOW %s %s", g_selected, action_line);
        if (audit_append(g_selected, action_line, "OK", xerr,
                         via_relay) != 0)
            log_line("AID AUDIT FAIL %s %s: action not logged",
                     g_selected, action_line);
        snprintf(detail, detail_cap, "%s", xerr);
        return 1;
    }
    if (xrc == -2) {
        /* Policy refusal from the executor (the protected-apps
         * guard): a denial, not a failure — the design's distinct
         * "AID DENIED … protected app" line (§2.6 check 3). */
        log_line("AID DENIED %s %s (protected app)", g_selected,
                 action_line);
        if (audit_append(g_selected, action_line, "DENIED",
                         "protected app", via_relay) != 0)
            log_line("AID AUDIT FAIL %s %s: denial not logged",
                     g_selected, action_line);
        snprintf(detail, detail_cap, "protected app");
        return 0;
    }
    log_line("AID EXEC FAIL %s %s: %s", g_selected, action_line, xerr);
    if (audit_append(g_selected, action_line, "FAILED", xerr,
                     via_relay) != 0)
        log_line("AID AUDIT FAIL %s %s: failure not logged",
                 g_selected, action_line);
    snprintf(detail, detail_cap, "%s", xerr);
    return -1;
}

/* ------------------------------------------------------------------ */
/* backends: spawn + run                                               */
/* ------------------------------------------------------------------ */

/* Stash the first backend ERR chatter line (a model backend prints
 * one, then
 * END, when the API call fails: no key, unreachable, HTTP status,
 * malformed). Only the first is kept — it is the root cause — and the
 * text is single-line by construction, so the reply stays one line.
 * A no-op when the stash is already set or the caller passed none. */
static void stash_backend_err(char *backend_err, size_t backend_errcap,
                              const char *line)
{
    if (!backend_err || backend_errcap == 0 || backend_err[0] != '\0')
        return;
    snprintf(backend_err, backend_errcap, "%s", line + 4);
    for (char *p = backend_err; *p; p++) {
        if (*p == '\n' || *p == '\r')
            *p = ' ';
    }
}

/* Stash the first backend TEXT line (a model backend prints one,
 * then END,
 * when the model answers in prose: the turn's final text). Only the
 * first is kept; the text is single-line by construction (the
 * backend escapes newlines), so the reply stays one line. A no-op
 * when the stash is already set or the caller passed none. */
static void stash_backend_text(char *backend_text, size_t backend_textcap,
                               const char *line)
{
    if (!backend_text || backend_textcap == 0 || backend_text[0] != '\0')
        return;
    /* Bounded copy, not snprintf: the TEXT line can be TEXT_CAP
     * (the backend's cap), one longer than the stash holds with its
     * NUL — truncate the tail, never overrun. */
    size_t n = strlen(line + 5);
    if (n >= backend_textcap)
        n = backend_textcap - 1;
    memcpy(backend_text, line + 5, n);
    backend_text[n] = '\0';
    for (char *p = backend_text; *p; p++) {
        if (*p == '\n' || *p == '\r')
            *p = ' ';
    }
}

/* Run one backend on a task: write the task line to its stdin, read
 * action lines from its stdout until END / EOF / timeout. timeout_s
 * and max_actions are the backend's own limits (P0: read from its
 * .limits file, defaults 5 s / 32); a runaway backend is still
 * killed — the timeout grows, it does not disappear. The task line
 * may be TASK_CAP (16 KiB); backend action lines stay LINE_CAP.
 * Returns 0 with the parsed actions, -1 with reason in err. An
 * ERR chatter line the backend prints is stashed in backend_err
 * (first one only) so the reply can name the failure's cause. */
static int run_backend(const char *backend_path, const char *task,
                       int timeout_s, size_t max_actions,
                       struct action *actions, size_t *n_actions,
                       char *err, size_t errcap,
                       char *backend_err, size_t backend_errcap)
{
    if (backend_err && backend_errcap > 0)
        backend_err[0] = '\0';
    int in_pipe[2], out_pipe[2];
    if (pipe(in_pipe) != 0 || pipe(out_pipe) != 0) {
        snprintf(err, errcap, "cannot create pipes");
        return -1;
    }
    pid_t pid = fork();
    if (pid < 0) {
        close(in_pipe[0]);
        close(in_pipe[1]);
        close(out_pipe[0]);
        close(out_pipe[1]);
        snprintf(err, errcap, "fork failed: %s", strerror(errno));
        return -1;
    }
    if (pid == 0) {
        /* Child: async-signal-safe calls only, then exec. */
        close(in_pipe[1]);
        close(out_pipe[0]);
        dup2(in_pipe[0], STDIN_FILENO);
        dup2(out_pipe[1], STDOUT_FILENO);
        int nullfd = open("/dev/null", O_WRONLY);
        if (nullfd >= 0)
            dup2(nullfd, STDERR_FILENO);
        execl(backend_path, backend_path, (char *)NULL);
        _exit(127);
    }
    close(in_pipe[0]);
    close(out_pipe[1]);

    /* Feed the task, then close stdin (the backend reads one line). */
    char task_line[TASK_CAP + 2];
    snprintf(task_line, sizeof(task_line), "%s\n", task);
    size_t off = 0, total = strlen(task_line);
    while (off < total) {
        ssize_t w = write(in_pipe[1], task_line + off, total - off);
        if (w <= 0)
            break;
        off += (size_t)w;
    }
    close(in_pipe[1]);

    *n_actions = 0;
    int rc = 0;
    char line[LINE_CAP];
    size_t llen = 0;
    int saw_end = 0;
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += timeout_s;
    for (;;) {
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        long remain_ms =
            (deadline.tv_sec - now.tv_sec) * 1000 +
            (deadline.tv_nsec - now.tv_nsec) / 1000000;
        if (remain_ms <= 0) {
            kill(pid, SIGKILL);
            snprintf(err, errcap, "backend timed out");
            rc = -1;
            break;
        }
        struct pollfd pfd = { .fd = out_pipe[0], .events = POLLIN };
        int pr = poll(&pfd, 1, (int)remain_ms);
        if (pr < 0) {
            if (errno == EINTR)
                continue;
            snprintf(err, errcap, "poll failed: %s", strerror(errno));
            rc = -1;
            break;
        }
        if (pr == 0) {
            kill(pid, SIGKILL);
            snprintf(err, errcap, "backend timed out");
            rc = -1;
            break;
        }
        char c;
        ssize_t r = read(out_pipe[0], &c, 1);
        if (r == 0)
            break; /* EOF */
        if (r < 0) {
            if (errno == EINTR)
                continue;
            snprintf(err, errcap, "read failed: %s", strerror(errno));
            rc = -1;
            break;
        }
        if (c == '\n') {
            line[llen] = '\0';
            llen = 0;
            if (strcmp(line, "END") == 0) {
                saw_end = 1;
                break;
            }
            if (line[0] == '\0')
                continue;
            if (*n_actions >= max_actions) {
                snprintf(err, errcap, "backend proposed too many actions");
                rc = -1;
                break;
            }
            struct action a;
            if (parse_action(line, &a) == 0) {
                actions[(*n_actions)++] = a;
            } else if (strncmp(line, "ERR ", 4) == 0) {
                /* A backend ERR line is why it produced no actions —
                 * stash the first one so the reply names the cause
                 * instead of a bare 0/0/0. */
                stash_backend_err(backend_err, backend_errcap, line);
            }
            /* Unparseable lines are ignored, not fatal: a backend
             * may print chatter; only action-shaped lines act. */
        } else if (llen + 1 < sizeof(line)) {
            line[llen++] = c;
        }
    }
    close(out_pipe[0]);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
    }
    if (rc == 0 && !saw_end) {
        /* EOF without END: accept the actions read so far (the
         * backend may just exit); log it so a sloppy backend is
         * visible in the log. */
        log_line("AID backend ended without END (%zu actions kept)",
                 *n_actions);
    }
    return rc;
}

/* Read one line from fd with a deadline (timeout_s from now).
 * Returns 1 with the line (NUL-terminated, newline stripped), 0 on
 * EOF, -1 on timeout, -2 on a read error. A line longer than the
 * buffer is truncated, not fatal — the rest is discarded up to the
 * newline, matching run_backend. */
static int read_line_deadline(int fd, char *line, size_t cap,
                              int timeout_s)
{
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += timeout_s;
    size_t llen = 0;
    for (;;) {
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        long remain_ms = (deadline.tv_sec - now.tv_sec) * 1000 +
                         (deadline.tv_nsec - now.tv_nsec) / 1000000;
        if (remain_ms <= 0)
            return -1;
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int pr = poll(&pfd, 1, (int)remain_ms);
        if (pr < 0) {
            if (errno == EINTR)
                continue;
            return -2;
        }
        if (pr == 0)
            return -1;
        char c;
        ssize_t r = read(fd, &c, 1);
        if (r == 0)
            return 0;
        if (r < 0) {
            if (errno == EINTR)
                continue;
            return -2;
        }
        if (c == '\n') {
            line[llen] = '\0';
            return 1;
        }
        if (llen + 1 < cap)
            line[llen++] = c;
    }
}

/* Write the whole buffer, ignoring a dead pipe (a batch backend
 * that already exited). Returns 0 on success, -1 when the pipe is
 * gone — the caller treats that as "the backend left" and reads
 * on to EOF. */
static int write_all_quiet(int fd, const char *buf, size_t len)
{
    size_t off = 0;
    while (off < len) {
        ssize_t w = write(fd, buf + off, len - off);
        if (w <= 0)
            return -1;
        off += (size_t)w;
    }
    return 0;
}

/* Session protocol (P1, §1.4.1, phase 2): the daemon and the
 * backend talk action-by-action, so the agent loop can run
 * read -> fix -> re-check in one session instead of one shot.
 *
 * The daemon writes "SESSION\n" then the task line to the
 * backend's stdin (the marker tells the backend it is in session
 * mode; a backend run via ASK sees the task directly, no marker).
 * After each action the daemon writes "RESULT OK <detail>" /
 * "RESULT DENIED <perm>" / "RESULT FAILED <reason>" back to the
 * backend's stdin, so the backend learns what happened and can
 * re-plan. The backend ends the session by printing END.
 *
 * Per-action budget (D8): each action read gets a fresh deadline
 * of the backend's own timeout (the model backends 300 s, others
 * 5 s) — the single-shot timeout is replaced, not removed. Total
 * actions are capped by max_actions (the model backends 64, others
 * 32). A batch backend
 * that prints all its actions then END still works: the RESULT
 * writes to a dead pipe fail silently and the actions run in
 * order.
 *
 * Returns 0 with the counts filled in, -1 with reason in err when
 * the session cannot start or nothing ran (a timeout with partial
 * progress is a 0 with the counts so far — the work already done
 * is real and the reply says so), -2 with err "device locked"
 * when the device locked mid-session (P5: the backend already got
 * RESULT FAILED device locked for the refused action; the caller
 * replies a plain lock error). via_relay (Phase 2) is threaded
 * to run_one_action so relay-driven actions are marked in the audit
 * log; it changes the marking only, never the grant decision. A
 * backend TEXT line is stashed in backend_text (phase 3, B1; first
 * one only, NULL when the caller does not want it) so the caller
 * can carry the turn's prose answer. A backend PART line (P9b) is a
 * slice of the model's prose arriving mid-turn: it is not an
 * action, and on_part is called with it the moment it arrives (NULL
 * when the caller does not stream — a SESSION, or a CHAT turn with
 * no socket client — and the line is chatter there). A backend
 * PROGRESS line (P9d) is a build-loop step arriving mid-turn, and
 * on_part is called with it the same way. The per-action
 * budget still bounds the turn: a PART or PROGRESS line is one more line read
 * under the same deadline, like an action line. */
typedef void (*part_fn)(void *ctx, const char *line);

static int run_session(const char *backend_path, const char *task,
                       int timeout_s, size_t max_actions, int *allowed,
                       int *denied, int *failed, char *err,
                       size_t errcap, int via_relay,
                       char *backend_err, size_t backend_errcap,
                       char *backend_text, size_t backend_textcap,
                       part_fn on_part, void *part_ctx)
{
    *allowed = *denied = *failed = 0;
    if (backend_err && backend_errcap > 0)
        backend_err[0] = '\0';
    if (backend_text && backend_textcap > 0)
        backend_text[0] = '\0';
    int in_pipe[2], out_pipe[2];
    if (pipe(in_pipe) != 0 || pipe(out_pipe) != 0) {
        snprintf(err, errcap, "cannot create pipes");
        return -1;
    }
    pid_t pid = fork();
    if (pid < 0) {
        close(in_pipe[0]);
        close(in_pipe[1]);
        close(out_pipe[0]);
        close(out_pipe[1]);
        snprintf(err, errcap, "fork failed: %s", strerror(errno));
        return -1;
    }
    if (pid == 0) {
        close(in_pipe[1]);
        close(out_pipe[0]);
        dup2(in_pipe[0], STDIN_FILENO);
        dup2(out_pipe[1], STDOUT_FILENO);
        int nullfd = open("/dev/null", O_WRONLY);
        if (nullfd >= 0)
            dup2(nullfd, STDERR_FILENO);
        execl(backend_path, backend_path, (char *)NULL);
        _exit(127);
    }
    close(in_pipe[0]);
    close(out_pipe[1]);

    /* Session marker, then the task line. The backend reads the
     * marker first; a backend that does not understand sessions
     * would read "SESSION" as its task — but every shipped backend
     * is P1-aware, and ASK still sends the task directly. */
    /* A1 catalog delivery: when any installed app declares typed
     * actions, the catalog rides as one HISTORY user line between
     * the SESSION marker and the task (before any stored HISTORY
     * lines in the task payload). A raw "CATALOG <json>" line
     * would break every shipped backend — muse-ai/openai-ai/
     * gemini-ai read the first non-HISTORY line as the task — but
     * all three already consume HISTORY lines, so the model sees
     * the catalog with no backend change, and a backend that
     * never emits INVOKE behaves exactly as before. An empty
     * catalog sends nothing (the pre-A1 payload, byte for byte).
     * ASK sends no catalog: its first line IS the task, and
     * appending catalog text would pollute keyword backends; the
     * catalog is also on the ACTIONS control verb. */
    char *catalog_line = a1_catalog_history_line();
    int task_write_failed =
        write_all_quiet(in_pipe[1], "SESSION\n", 8) != 0 ||
        (catalog_line &&
         write_all_quiet(in_pipe[1], catalog_line,
                         strlen(catalog_line)) != 0) ||
        write_all_quiet(in_pipe[1], task, strlen(task)) != 0 ||
        write_all_quiet(in_pipe[1], "\n", 1) != 0;
    free(catalog_line);
    if (task_write_failed) {
        close(in_pipe[1]);
        close(out_pipe[0]);
        int status = 0;
        while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
        }
        snprintf(err, errcap, "backend closed stdin");
        return -1;
    }

    int rc = 0;
    /* TEXT_CAP: the backend's TEXT line can be 8 KiB, and
     * read_line_deadline() drops bytes past the buffer — a LINE_CAP
     * buffer would cut the answer at 2047. Actions stay short; the
     * bigger buffer weakens nothing (parse_action bounds them). */
    char line[TEXT_CAP + 16];
    for (;;) {
        int done = *allowed + *denied + *failed;
        if (done >= (int)max_actions) {
            /* Cap reached: the session ends normally with the
             * counts so far — the backend proposed more than its
             * budget allows, and the work already done is real. */
            log_line("AID session action cap reached (%zu)",
                     max_actions);
            break;
        }
        int lr = read_line_deadline(out_pipe[0], line, sizeof(line),
                                    timeout_s);
        if (lr == 0)
            break; /* EOF: the backend left */
        if (lr == -1) {
            /* Per-action budget spent. With partial progress the
             * session is a success with the counts so far; with
             * nothing done it is a failure, like ASK. */
            if (done == 0) {
                snprintf(err, errcap, "backend timed out");
                rc = -1;
            } else {
                log_line("AID session timed out after %d actions",
                         done);
            }
            break;
        }
        if (lr == -2) {
            snprintf(err, errcap, "read failed: %s", strerror(errno));
            rc = -1;
            break;
        }
        if (strcmp(line, "END") == 0)
            break;
        if (line[0] == '\0')
            continue;
        /* P9b: a backend PART line is a slice of the model's prose
         * arriving mid-turn — not an action, so it never reaches
         * parse_action. The streaming caller forwards it at once;
         * every other caller passes NULL and it is chatter.
         * P9d: a backend PROGRESS line is a build-loop step arriving
         * mid-turn — also not an action, forwarded the same way, so
         * the builder screen can show the build progressing. */
        if (strncmp(line, "PART ", 5) == 0 ||
            strncmp(line, "PROGRESS ", 9) == 0) {
            if (on_part)
                on_part(part_ctx, line);
            continue;
        }
        struct action a;
        if (parse_action(line, &a) != 0) {
            if (strncmp(line, "ERR ", 4) == 0)
                stash_backend_err(backend_err, backend_errcap, line);
            else if (strncmp(line, "TEXT ", 5) == 0)
                stash_backend_text(backend_text, backend_textcap, line);
            continue; /* chatter, not an action */
        }
        /* 8 KiB: an A1 OBSERVE line carries the action's JSON
         * result (capped in the A1 core); other details are
         * short. */
        char detail[8192];
        int outcome = run_one_action(&a, detail, sizeof(detail),
                                     via_relay);
        if (outcome == 1)
            (*allowed)++;
        else if (outcome == 0 || outcome == 2)
            (*denied)++;
        else
            (*failed)++;
        /* The RESULT must be one line: an executor detail never
         * carries a newline, but strip one anyway so a future
         * detail cannot split the protocol. */
        for (char *p = detail; *p; p++) {
            if (*p == '\n' || *p == '\r')
                *p = ' ';
        }
        char result[8448];
        if (strcmp(a.verb, "INVOKE") == 0 ||
            strcmp(a.verb, "STATE") == 0) {
            /* A1: the detail already IS the OBSERVE line
             * (ok / state / error / consent_required) — the
             * typed observation the backend re-plans on. The
             * model backends feed whatever line arrives back to
             * the model, so this needs no backend change. */
            snprintf(result, sizeof(result), "%s\n", detail);
        } else {
            snprintf(result, sizeof(result), "RESULT %s %s\n",
                     outcome == 1 ? "OK" : outcome == 0 ? "DENIED"
                                                         : "FAILED",
                     detail);
        }
        /* A dead pipe (batch backend) is not an error: the actions
         * still ran, and the next read returns EOF. */
        (void)!write_all_quiet(in_pipe[1], result, strlen(result));
        if (outcome == -3) {
            /* Lock abort (P5): the device locked mid-session.
             * The backend already got its RESULT (FAILED device
             * locked) above, so it knows its next verb failed on
             * the lock; the session ends here with rc -2 and
             * err "device locked" — the caller replies a plain
             * lock error, never a backend failure, and the
             * backend must not retry or queue the action. */
            snprintf(err, errcap, "device locked");
            rc = -2;
            break;
        }
    }
    close(in_pipe[1]);
    close(out_pipe[0]);
    /* Bounded reap: a backend that printed END exits on its own;
     * one that is still waiting on stdin gets EOF and should exit
     * too. A hung backend is killed after 2 s — the daemon must
     * not block on it. */
    int status = 0;
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += 2;
    int reaped = 0;
    for (;;) {
        pid_t w = waitpid(pid, &status, WNOHANG);
        if (w == pid) {
            reaped = 1;
            break;
        }
        if (w < 0 && errno != EINTR)
            break;
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        if (now.tv_sec > deadline.tv_sec ||
            (now.tv_sec == deadline.tv_sec &&
             now.tv_nsec >= deadline.tv_nsec))
            break;
        struct timespec nap = { .tv_sec = 0, .tv_nsec = 50 * 1000000 };
        nanosleep(&nap, NULL);
    }
    if (!reaped) {
        kill(pid, SIGKILL);
        while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
        }
    }
    return rc;
}

/* ------------------------------------------------------------------ */
/* conversations (phase 3, B1)                                         */
/* ------------------------------------------------------------------ */

/* A conversation's stored turns. The user message is stored raw;
 * the assistant turn is stored exactly as the backend's TEXT line
 * carried it (WRITE-escaped, one line) so it can be written back
 * as a HISTORY line without re-escaping. P9c: the turns persist
 * on disk (one file per conversation), so the store survives the
 * daemon; the in-memory slots hold only the open conversations. */
struct chat_turn {
    char role; /* 'U' user, 'A' assistant */
    char text[MAX_CHAT_MSG];
};

struct chat {
    int in_use;
    char id[32];
    struct chat_turn turns[MAX_CHAT_TURNS];
    size_t n_turns;
};

static struct chat g_chats[MAX_CHATS];
static unsigned g_chat_next = 1;

static struct chat *chat_find(const char *id)
{
    for (int i = 0; i < MAX_CHATS; i++)
        if (g_chats[i].in_use && strcmp(g_chats[i].id, id) == 0)
            return &g_chats[i];
    return NULL;
}

static struct chat *chat_new(void)
{
    for (int i = 0; i < MAX_CHATS; i++) {
        if (g_chats[i].in_use)
            continue;
        struct chat *c = &g_chats[i];
        memset(c, 0, sizeof(*c));
        c->in_use = 1;
        snprintf(c->id, sizeof(c->id), "chat-%u", g_chat_next++);
        return c;
    }
    return NULL;
}

/* Drop the oldest user+assistant pair (two turns). A lone user turn
 * (no assistant reply yet) drops alone. */
static void chat_drop_oldest_pair(struct chat *c)
{
    size_t drop = c->n_turns >= 2 ? 2 : c->n_turns;
    if (drop == 0)
        return;
    memmove(&c->turns[0], &c->turns[drop],
            (c->n_turns - drop) * sizeof(c->turns[0]));
    c->n_turns -= drop;
}

/* Store one turn. The store holds at most MAX_CHAT_TURNS: the
 * oldest pair goes so the newest turn always fits. A turn longer
 * than the slot is refused (the caller reports it), never
 * truncated — a cut turn would teach the model a message that was
 * never sent. */
static int chat_add_turn(struct chat *c, char role, const char *text)
{
    if (strlen(text) >= MAX_CHAT_MSG)
        return -1;
    if (c->n_turns >= MAX_CHAT_TURNS)
        chat_drop_oldest_pair(c);
    struct chat_turn *t = &c->turns[c->n_turns++];
    t->role = role;
    snprintf(t->text, sizeof(t->text), "%s", text);
    return 0;
}

/* ------------------------------------------------------------------ */
/* history persistence (P9c)                                           */
/* ------------------------------------------------------------------ */

/* One file per conversation: <dir>/<id>.txt. The first line is the
 * `CHAT <id>` header (the file names itself, so a stray file is
 * recognisable); each turn is one `U <escaped>` / `A <escaped>`
 * line, the same WRITE escaping the backend protocol uses — the
 * user turn is escaped on write (it is stored raw), the assistant
 * turn is already escaped. The file is written to <id>.txt.tmp
 * and renamed, like write_file_atomic, so a crash mid-write never
 * leaves a torn conversation. Best-effort throughout: a save that
 * fails is logged and the turn still completes — persistence must
 * never fail a conversation. */

/* A persisted line: the role prefix plus the longest escaped turn
 * (a TEXT_CAP raw turn, every byte an escape pair) plus the
 * newline. fgets reads with this cap; a longer line is a corrupt
 * file, never a split turn. */
#define CHAT_FILE_LINE_CAP (2 * MAX_CHAT_MSG + 64)

static void chat_file_path(const char *id, char *out, size_t cap)
{
    snprintf(out, cap, "%s/%s.txt", g_chats_dir, id);
}

/* The numeric suffix of a "chat-<n>" id, or -1 when the id is not
 * one the daemon generated. */
static long chat_id_num(const char *id)
{
    if (strncmp(id, "chat-", 5) != 0)
        return -1;
    char *end = NULL;
    long n = strtol(id + 5, &end, 10);
    if (end == id + 5 || *end != '\0' || n < 0)
        return -1;
    return n;
}

/* 1 when the filename is a persisted conversation (<id>.txt for a
 * daemon-generated id); the id is copied out. */
static int chat_file_id(const char *name, char *id, size_t cap)
{
    size_t n = strlen(name);
    if (n <= 4 || strcmp(name + n - 4, ".txt") != 0)
        return 0;
    if (n - 4 >= cap)
        return 0;
    memcpy(id, name, n - 4);
    id[n - 4] = '\0';
    return chat_id_num(id) >= 0;
}

/* Write one turn's text escaped (\ -> \\, newline -> \n, tab ->
 * \t), the same escaping payload_append applies. */
static void fputs_escaped(FILE *f, const char *s)
{
    for (const char *p = s; *p; p++) {
        if (*p == '\\')
            fputs("\\\\", f);
        else if (*p == '\n')
            fputs("\\n", f);
        else if (*p == '\t')
            fputs("\\t", f);
        else
            fputc(*p, f);
    }
}

/* Save one conversation to disk (mkdir -p first; a missing data
 * disk is a logged failure, not a fatal one). Returns 0 on
 * success, -1 on failure. A conversation with no turns has no
 * file: there is nothing to reopen. */
static int chat_save(struct chat *c)
{
    if (c->n_turns == 0)
        return 0;
    if (mkdir_p(g_chats_dir) != 0) {
        log_line("AID CHAT SAVE FAIL chat=%s: cannot create %s",
                 c->id, g_chats_dir);
        return -1;
    }
    char path[4096];
    char tmp[4096];
    chat_file_path(c->id, path, sizeof(path));
    size_t n = strlen(path);
    if (n + 5 > sizeof(tmp))
        return -1;
    memcpy(tmp, path, n);
    memcpy(tmp + n, ".tmp", 5);
    FILE *f = fopen(tmp, "w");
    if (!f) {
        log_line("AID CHAT SAVE FAIL chat=%s: cannot write %s",
                 c->id, tmp);
        return -1;
    }
    fprintf(f, "CHAT %s\n", c->id);
    for (size_t i = 0; i < c->n_turns; i++) {
        struct chat_turn *t = &c->turns[i];
        fprintf(f, "%c ", t->role);
        /* The assistant turn is stored already escaped; the user
         * turn is stored raw and escaped here. */
        if (t->role == 'A')
            fputs(t->text, f);
        else
            fputs_escaped(f, t->text);
        fputc('\n', f);
    }
    if (fclose(f) != 0) {
        unlink(tmp);
        log_line("AID CHAT SAVE FAIL chat=%s: cannot close %s",
                 c->id, tmp);
        return -1;
    }
    if (rename(tmp, path) != 0) {
        unlink(tmp);
        log_line("AID CHAT SAVE FAIL chat=%s: cannot rename %s",
                 c->id, tmp);
        return -1;
    }
    return 0;
}

/* Truncate a title to cap bytes without splitting a UTF-8
 * sequence: back off over continuation bytes, then drop a
 * dangling lead byte. */
static void truncate_utf8(char *s, size_t cap)
{
    size_t n = strlen(s);
    if (n <= cap)
        return;
    n = cap;
    while (n > 0 && (s[n - 1] & 0xC0) == 0x80)
        n--;
    if (n > 0 && (s[n - 1] & 0xC0) == 0xC0)
        n--;
    s[n] = '\0';
}

/* Load one persisted conversation into a free in-memory slot,
 * keeping its id (a reopen, not a new conversation). Returns the
 * slot, or NULL when there is no free slot, no file, or the file
 * is corrupt (a wrong header, a line past the cap, a bad role).
 * A corrupt file is skipped with a log line, never fatal — the
 * conversation is lost, the daemon is not. */
static struct chat *chat_load(const char *id)
{
    char path[4096];
    chat_file_path(id, path, sizeof(path));
    FILE *f = fopen(path, "r");
    if (!f)
        return NULL;
    char line[CHAT_FILE_LINE_CAP];
    if (!fgets(line, sizeof(line), f)) {
        fclose(f);
        log_line("AID CHAT LOAD FAIL chat=%s: empty file", id);
        return NULL;
    }
    /* A line past the cap does not end in a newline and is not
     * EOF: the file is corrupt. */
    size_t hlen = strlen(line);
    if (hlen > 0 && line[hlen - 1] != '\n' && !feof(f)) {
        fclose(f);
        log_line("AID CHAT LOAD FAIL chat=%s: header too long", id);
        return NULL;
    }
    if (line[hlen - 1] == '\n')
        line[--hlen] = '\0';
    char header[64];
    snprintf(header, sizeof(header), "CHAT %s", id);
    if (strcmp(line, header) != 0) {
        fclose(f);
        log_line("AID CHAT LOAD FAIL chat=%s: bad header", id);
        return NULL;
    }
    struct chat *c = NULL;
    for (int i = 0; i < MAX_CHATS; i++) {
        if (g_chats[i].in_use)
            continue;
        c = &g_chats[i];
        break;
    }
    if (!c) {
        fclose(f);
        return NULL;
    }
    memset(c, 0, sizeof(*c));
    c->in_use = 1;
    snprintf(c->id, sizeof(c->id), "%s", id);
    while (fgets(line, sizeof(line), f)) {
        size_t len = strlen(line);
        if (len > 0 && line[len - 1] != '\n' && !feof(f)) {
            /* A turn past the cap: the file is corrupt. Drop
             * the half-loaded slot rather than serve a cut
             * conversation. */
            c->in_use = 0;
            c->n_turns = 0;
            fclose(f);
            log_line("AID CHAT LOAD FAIL chat=%s: turn too long", id);
            return NULL;
        }
        if (len > 0 && line[len - 1] == '\n')
            line[--len] = '\0';
        if (len < 3 || line[1] != ' ')
            continue; /* a blank or malformed line: skip it */
        char role = line[0];
        if (role != 'U' && role != 'A')
            continue;
        const char *wire = line + 2;
        if (role == 'U') {
            /* Stored raw, so unescape the file form back. */
            char *raw = unescape_write_content(wire);
            if (!raw)
                continue;
            chat_add_turn(c, 'U', raw);
            free(raw);
        } else {
            /* Stored already escaped: keep it as-is. */
            chat_add_turn(c, 'A', wire);
        }
    }
    fclose(f);
    /* The loaded id must never collide with a future NEW: a
     * file from a previous boot counts for the counter. */
    long num = chat_id_num(id);
    if (num >= 0 && (unsigned long)num >= g_chat_next)
        g_chat_next = (unsigned)num + 1;
    return c;
}

/* Scan the persisted directory for conversation files. The ids
 * come back sorted oldest-first (ascending numeric id); at most
 * cap ids are collected (the directory holds at most MAX_CHATS
 * by construction, so a larger cap only bounds a hand-filled
 * directory). Returns the count, or -1 when the directory cannot
 * be read (first run: no directory yet is 0, not an error). */
static int chats_scan(char ids[][32], int cap)
{
    DIR *d = opendir(g_chats_dir);
    if (!d)
        return 0;
    int n = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        char id[32];
        if (!chat_file_id(ent->d_name, id, sizeof(id)))
            continue;
        if (n >= cap)
            continue;
        /* Insertion sort, ascending by numeric id. */
        long num = chat_id_num(id);
        int at = n;
        while (at > 0 &&
               chat_id_num(ids[at - 1]) > num) {
            snprintf(ids[at], sizeof(ids[0]), "%s", ids[at - 1]);
            at--;
        }
        snprintf(ids[at], sizeof(ids[0]), "%s", id);
        n++;
    }
    closedir(d);
    return n;
}

/* At startup: the persisted ids set the NEW counter above the
 * highest file, so a fresh conversation never reuses an id whose
 * file still exists (a reuse would overwrite that conversation
 * on its first save). Missing directory is first run. */
static void chats_init_next(void)
{
    char ids[64][32];
    int n = chats_scan(ids, 64);
    long max = -1;
    for (int i = 0; i < n; i++) {
        long num = chat_id_num(ids[i]);
        if (num > max)
            max = num;
    }
    if (max >= 0) {
        g_chat_next = (unsigned)max + 1;
        log_line("AID chats persisted=%d next=chat-%u", n, g_chat_next);
    }
}

/* Evict persisted conversations down to the cap: while the
 * directory holds MAX_CHATS or more files, delete the oldest
 * file whose conversation is not open in memory (an open
 * conversation's file is re-saved at its next turn end, so
 * evicting it would not free the slot). Called on CHAT NEW, so
 * the disk holds at most MAX_CHATS conversations. Stops when no
 * closed file is left — with a free in-memory slot there is
 * always one, so the loop is bounded. */
static void chats_evict_to_cap(void)
{
    for (;;) {
        char ids[64][32];
        int n = chats_scan(ids, 64);
        if (n < MAX_CHATS)
            return;
        int evicted = 0;
        for (int i = 0; i < n; i++) {
            if (chat_find(ids[i]))
                continue;
            char path[4096];
            chat_file_path(ids[i], path, sizeof(path));
            if (unlink(path) == 0) {
                log_line("AID CHAT EVICT chat=%s", ids[i]);
                evicted = 1;
            }
            break;
        }
        if (!evicted)
            return;
    }
}

/* Read one file's listing: the turn count and the title (the
 * first user message, unescaped, truncated to CHAT_TITLE_LEN
 * bytes, re-escaped to one line). Returns 0 on success, -1 when
 * the file cannot be read. A corrupt file reports 0 turns and
 * an empty title — LIST never fails on one bad file. */
static int chat_read_meta(const char *id, int *turns, char *title,
                          size_t title_cap)
{
    *turns = 0;
    title[0] = '\0';
    char path[4096];
    chat_file_path(id, path, sizeof(path));
    FILE *f = fopen(path, "r");
    if (!f)
        return -1;
    char line[CHAT_FILE_LINE_CAP];
    /* The header line: a file without its `CHAT <id>` header is
     * corrupt, and LIST skips it (like OPEN refuses it) rather
     * than listing a conversation that is not one. */
    if (!fgets(line, sizeof(line), f)) {
        fclose(f);
        return -1;
    }
    size_t hlen = strlen(line);
    if (hlen > 0 && line[hlen - 1] != '\n' && !feof(f)) {
        fclose(f);
        return -1;
    }
    if (hlen > 0 && line[hlen - 1] == '\n')
        line[--hlen] = '\0';
    char header[64];
    snprintf(header, sizeof(header), "CHAT %s", id);
    if (strcmp(line, header) != 0) {
        fclose(f);
        return -1;
    }
    while (fgets(line, sizeof(line), f)) {
        size_t len = strlen(line);
        if (len > 0 && line[len - 1] != '\n' && !feof(f)) {
            fclose(f);
            return -1;
        }
        if (len > 0 && line[len - 1] == '\n')
            line[--len] = '\0';
        if (len < 3 || line[1] != ' ')
            continue;
        if (line[0] != 'U' && line[0] != 'A')
            continue;
        (*turns)++;
        if (line[0] == 'U' && title[0] == '\0') {
            char *raw = unescape_write_content(line + 2);
            if (!raw)
                continue;
            snprintf(title, title_cap, "%s", raw);
            free(raw);
            truncate_utf8(title, CHAT_TITLE_LEN);
        }
    }
    fclose(f);
    return 0;
}

/* Append src to buf[pos..cap), escaping \ -> \\, newline -> \n,
 * tab -> \t when escape is set. Returns 0, or -1 when it would
 * overflow. */
static int payload_append(char *buf, size_t *pos, size_t cap,
                          const char *src, int escape)
{
    for (const char *p = src; *p; p++) {
        char c = *p;
        if (escape && (c == '\\' || c == '\n' || c == '\t')) {
            if (*pos + 2 >= cap)
                return -1;
            buf[(*pos)++] = '\\';
            buf[(*pos)++] =
                c == '\\' ? '\\' : c == '\n' ? 'n' : 't';
        } else {
            if (*pos + 1 >= cap)
                return -1;
            buf[(*pos)++] = c;
        }
    }
    return 0;
}

/* Compose the backend payload for a CHAT turn: the stored HISTORY
 * lines (oldest first) followed by the new message as the task
 * line. Returns the payload length, or -1 when it does not fit in
 * cap bytes. The caller drops the oldest turn pair and retries;
 * the newest message always fits on its own (it is bounded by
 * MAX_CHAT_MSG, far below cap). */
static int chat_payload(struct chat *c, const char *msg, char *buf,
                        size_t cap)
{
    size_t pos = 0;
    for (size_t i = 0; i < c->n_turns; i++) {
        struct chat_turn *t = &c->turns[i];
        if (payload_append(buf, &pos, cap, "HISTORY ", 0) != 0)
            return -1;
        if (payload_append(buf, &pos, cap,
                           t->role == 'U' ? "user" : "assistant",
                           0) != 0)
            return -1;
        if (payload_append(buf, &pos, cap, " ", 0) != 0)
            return -1;
        /* User turns are stored raw, so they are escaped here;
         * assistant turns are stored already escaped. */
        if (payload_append(buf, &pos, cap, t->text,
                           t->role == 'U') != 0)
            return -1;
        if (payload_append(buf, &pos, cap, "\n", 0) != 0)
            return -1;
    }
    if (payload_append(buf, &pos, cap, msg, 0) != 0)
        return -1;
    buf[pos] = '\0';
    return (int)pos;
}

/* ------------------------------------------------------------------ */
/* lock gate (P5, lock-screen program)                                 */
/* ------------------------------------------------------------------ */

/* The compositor bridge socket: $XDG_RUNTIME_DIR/
 * sevyn-compositor.sock, /run/sevyn-compositor.sock when the var
 * is unset (init exports XDG_RUNTIME_DIR=/run in the image; the
 * same rule the host's compositor-bridge and the relay's capture
 * client use). SEVYN_COMPOSITOR_SOCK overrides the whole path
 * (host tests point it at a fake bridge). */
#define LOCK_BRIDGE_SOCK_NAME "sevyn-compositor.sock"
#define LOCK_STATUS_TIMEOUT_MS 2000

static const char *compositor_sock_path(void)
{
    const char *override = getenv("SEVYN_COMPOSITOR_SOCK");
    if (override && *override)
        return override;
    static char path[4096];
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    if (runtime && *runtime)
        snprintf(path, sizeof(path), "%s/%s", runtime,
                 LOCK_BRIDGE_SOCK_NAME);
    else
        snprintf(path, sizeof(path), "/run/%s",
                 LOCK_BRIDGE_SOCK_NAME);
    return path;
}

/* Parse the locked bit out of a lock-status reply line:
 * `{"ok":true,"op":"lock-status","locked":<bool>}`. Returns 1 /
 * 0, or -1 when the line carries no locked bit. */
static int lock_reply_locked(const char *line)
{
    const char *p = strstr(line, "\"locked\"");
    if (!p)
        return -1;
    p += 8;
    while (*p == ' ' || *p == '\t' || *p == ':')
        p++;
    if (strncmp(p, "true", 4) == 0)
        return 1;
    if (strncmp(p, "false", 5) == 0)
        return 0;
    return -1;
}

/* Query the compositor's lock-status op (Genesis P1):
 * `{"v":1,"op":"lock-status"}` replies
 * `{"ok":true,"op":"lock-status","locked":<bool>}`. Returns 1
 * when the session is locked, 0 when it is not, -1 when the
 * state cannot be determined (no compositor socket, no reply,
 * malformed reply). -1 is NOT locked: there is no session lock
 * without a live compositor — the fail-closed property (a dead
 * lock client leaves the session locked) lives in Genesis, and
 * a compositor that is down has no session at all. Callers
 * treat -1 as "not locked", so the AI keeps working when the
 * compositor is absent (host tests, headless runs) and a lock
 * is only ever asserted on a positive reply. */
static int lock_is_locked(void)
{
    const char *path = compositor_sock_path();
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0)
        return -1;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) {
        close(fd);
        return -1;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }
    static const char req[] = "{\"v\":1,\"op\":\"lock-status\"}\n";
    size_t off = 0;
    while (off < sizeof(req) - 1) {
        ssize_t w = write(fd, req + off, sizeof(req) - 1 - off);
        if (w <= 0) {
            close(fd);
            return -1;
        }
        off += (size_t)w;
    }
    /* Read lines until the lock-status reply arrives (other
     * lines on this connection, if any, are not lock-status
     * replies and are skipped — the same shape as the relay's
     * capture client). Bounded by one deadline, not per read:
     * a compositor that dribbles lines forever must not wedge
     * the daemon's poll loop. */
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += LOCK_STATUS_TIMEOUT_MS / 1000;
    char buf[4096];
    size_t len = 0;
    for (;;) {
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        long remain_ms =
            (long)(deadline.tv_sec - now.tv_sec) * 1000 +
            (long)(deadline.tv_nsec - now.tv_nsec) / 1000000;
        if (remain_ms <= 0) {
            close(fd);
            return -1;
        }
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int pr = poll(&pfd, 1, (int)remain_ms);
        if (pr <= 0) {
            close(fd);
            return -1;
        }
        if (len >= sizeof(buf) - 1) {
            close(fd);
            return -1;
        }
        ssize_t n = read(fd, buf + len, sizeof(buf) - 1 - len);
        if (n <= 0) {
            close(fd);
            return -1;
        }
        len += (size_t)n;
        buf[len] = '\0';
        char *nl;
        while ((nl = strchr(buf, '\n')) != NULL) {
            *nl = '\0';
            if (strstr(buf, "\"lock-status\"") != NULL) {
                int locked = lock_reply_locked(buf);
                close(fd);
                return locked;
            }
            size_t rest = len - (size_t)(nl - buf) - 1;
            memmove(buf, nl + 1, rest);
            len = rest;
            buf[len] = '\0';
        }
    }
}

/* ------------------------------------------------------------------ */
/* command handling                                                    */
/* ------------------------------------------------------------------ */

/* Run one verb. `reply` is called with the reply line for socket
 * clients (NULL for control-serial callers, whose replies go to the
 * console instead). Mirrors appd's run_verb. via_relay (Phase 2)
 * marks the client as the relay agent (detected at accept() from
 * the peer exe basename); it is threaded to the ASK/SESSION paths
 * for audit marking and, for SESSION, the ai.relay transitions.
 * The control-serial caller passes 0. */
typedef void (*reply_fn)(void *ctx, const char *line);

/* ------------------------------------------------------------------ */
/* A1 typed actions (design §§4-7, slice A1)                           */
/* ------------------------------------------------------------------ */

/* Every .sevyn app may declare typed actions in its signed
 * manifest (`agent` block: {sdk, description, actions[]}). This
 * section is the daemon core that makes those declarations
 * callable by whichever AI backend is selected, through the same
 * permission model as every other action:
 *
 *   catalog    scan $SEVYN_AI_APPS_DIR/<app>/manifest.json
 *              (default /var/lib/sevyn/apps), parse the agent
 *              block, bind each app to its signing keyId when
 *              signature.keyId is present. A manifest claiming a
 *              reserved `system.*` id without system/protected
 *              true is refused (never catalogued).
 *   floors     effective risk = max(declared, floor), computed
 *              here, daemon-side: money/delete semantics are
 *              destructive; send/post/share/message semantics
 *              and secret params are at least sensitive. An app
 *              cannot under-label its way past consent.
 *   grant      action.invoke.routine/.sensitive/.destructive in
 *              the grant file say which tiers are reachable at
 *              all; per-app grants (/data/ai/action-grants.json)
 *              say routine on, sensitive ask, destructive ask by
 *              default, with sensitive "always" per app+action
 *              (revocable, re-validated on every read) and
 *              destructive "always" refused outright. God Mode
 *              auto-allows sensitive only when the marker also
 *              carries god_auto_sensitive true (default off);
 *              destructive always asks, two-step under God.
 *   consent    a sensitive/destructive invoke does NOT run
 *              inline: it parks as a pending consent, the backend
 *              gets OBSERVE consent_required id=..., the shell
 *              polls PENDING and answers CONSENT. This daemon is
 *              single-threaded, so the answer is processed when
 *              the current turn ends; the backend moves on and
 *              sees the outcome via RECEIPTS or its next
 *              STATE/INVOKE. Timeout (120 s) = denied; locking
 *              the device withdraws every pending consent.
 *              CONSENT is shell-only BY CONVENTION: it arrives on
 *              the same control socket as every verb and the
 *              daemon cannot prove the peer is the shell (any
 *              local process that can reach the socket could
 *              answer). The backend and the app have no path to
 *              it — no backend action line maps to CONSENT — and
 *              the lock gate still refuses it while locked.
 *   routing    the request is written as JSON to
 *              $SEVYN_AI_ACTION_DIR/requests/<id>.json
 *              {id, appId, action, params, consentId, ts}; the app
 *              (its @sevynos/agent SDK poll, slice A2) answers in
 *              results/<id>.json {ok, result} or
 *              {ok:false, error:{code, message}}. STATE is the
 *              same queue with action "__state". A foreground
 *              action launches/raises the app via appd first; a
 *              background action gets a short grace poll (a
 *              running app answers without being raised) and is
 *              launched via appd only if no result lands. No
 *              result inside the timeout is an honest timeout
 *              error, never a fake success.
 *   receipts   every invoke — allowed, denied, failed, timed
 *              out, consent-parked then answered — appends one
 *              audit line (fail-closed, like every action) and
 *              one JSON receipt to /data/ai/receipts.jsonl with
 *              secret/sensitive params redacted and file paths
 *              reduced to basenames.
 *   memory     opt-in only (default off): MEMORY enable|disable|
 *              list|add|delete over /data/ai/memory.json; when
 *              enabled, entries ride to the backend with the
 *              catalog as data, never instructions.
 *
 * Catalog delivery to backends is in run_session (a HISTORY user
 * line — the only pre-task line every shipped backend already
 * consumes); the same catalog is on the ACTIONS control verb. */

#define DEFAULT_APPS_DIR "/var/lib/sevyn/apps"
#define DEFAULT_ACTION_DIR "/data/ai/actions"
#define DEFAULT_ACTION_GRANTS "/data/ai/action-grants.json"
#define DEFAULT_RECEIPTS "/data/ai/receipts.jsonl"
#define DEFAULT_MEMORY "/data/ai/memory.json"
#define A1_MAX_APPS 128
#define A1_MAX_ACTIONS 64
#define A1_MAX_PARAMS 32
#define A1_MAX_PENDING 32
#define A1_CATALOG_JSON_CAP 12000
#define A1_RESULT_CAP (64 * 1024)

enum a1_risk { A1_ROUTINE = 0, A1_SENSITIVE = 1, A1_DESTRUCTIVE = 2 };
static const char *const a1_risk_names[3] = { "routine", "sensitive",
                                              "destructive" };

static int a1_risk_parse(const char *s)
{
    for (int i = 0; i < 3; i++)
        if (s && strcmp(s, a1_risk_names[i]) == 0)
            return i;
    return -1;
}

/* Small growable string buffer for JSON building. */
struct a1_sb {
    char *buf;
    size_t len, cap;
    int oom;
};

static void a1_sb_addn(struct a1_sb *sb, const char *s, size_t n)
{
    if (sb->oom)
        return;
    if (sb->len + n + 1 > sb->cap) {
        size_t cap = sb->cap ? sb->cap : 256;
        while (sb->len + n + 1 > cap)
            cap *= 2;
        char *nb = realloc(sb->buf, cap);
        if (!nb) {
            sb->oom = 1;
            return;
        }
        sb->buf = nb;
        sb->cap = cap;
    }
    memcpy(sb->buf + sb->len, s, n);
    sb->len += n;
    sb->buf[sb->len] = '\0';
}

static void a1_sb_add(struct a1_sb *sb, const char *s)
{
    a1_sb_addn(sb, s, strlen(s));
}

static void a1_sb_fmt(struct a1_sb *sb, const char *fmt, ...)
{
    char tmp[1024];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    if (n < 0)
        return;
    if ((size_t)n >= sizeof(tmp))
        n = (int)sizeof(tmp) - 1;
    a1_sb_addn(sb, tmp, (size_t)n);
}

/* Append s as a quoted, escaped JSON string. */
static void a1_sb_json_str(struct a1_sb *sb, const char *s)
{
    char *esc = json_escape(s ? s : "");
    a1_sb_add(sb, "\"");
    if (esc) {
        a1_sb_add(sb, esc);
        free(esc);
    }
    a1_sb_add(sb, "\"");
}

/* Serialize a parsed JSON value back to compact JSON. Numbers
 * re-emit their verbatim lexeme (numraw) so amounts round-trip. */
static void a1_sb_json_val(struct a1_sb *sb, const jval_t *v)
{
    if (!v) {
        a1_sb_add(sb, "null");
        return;
    }
    switch (v->type) {
    case J_NULL:
        a1_sb_add(sb, "null");
        break;
    case J_BOOL:
        a1_sb_add(sb, v->boolean ? "true" : "false");
        break;
    case J_NUM:
        if (v->numraw)
            a1_sb_add(sb, v->numraw);
        else
            a1_sb_fmt(sb, "%g", v->number);
        break;
    case J_STR:
        a1_sb_json_str(sb, v->string);
        break;
    case J_ARR:
        a1_sb_add(sb, "[");
        for (size_t i = 0; i < v->len; i++) {
            if (i)
                a1_sb_add(sb, ",");
            a1_sb_json_val(sb, v->items[i]);
        }
        a1_sb_add(sb, "]");
        break;
    case J_OBJ:
        a1_sb_add(sb, "{");
        for (size_t i = 0; i < v->len; i++) {
            if (i)
                a1_sb_add(sb, ",");
            a1_sb_json_str(sb, v->keys[i]);
            a1_sb_add(sb, ":");
            a1_sb_json_val(sb, v->items[i]);
        }
        a1_sb_add(sb, "}");
        break;
    }
}

static char *a1_sb_finish(struct a1_sb *sb)
{
    if (sb->oom) {
        free(sb->buf);
        return NULL;
    }
    if (!sb->buf)
        return strdup("");
    return sb->buf;
}

static double a1_env_double(const char *name, double dflt, double lo,
                            double hi)
{
    const char *v = getenv(name);
    if (!v || !*v)
        return dflt;
    char *end = NULL;
    double d = strtod(v, &end);
    if (end == v || d < lo || d > hi)
        return dflt;
    return d;
}

static double a1_now_mono(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

/* mkdir -p with a path buffer sized for real paths (the WRITE
 * executor's mkdir_p caps at 160 bytes, right for its roots). */
static int a1_mkdir_p(const char *path)
{
    char tmp[4096];
    size_t n = strlen(path);
    if (n == 0 || n >= sizeof(tmp))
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
    struct stat st;
    return (stat(tmp, &st) == 0 && S_ISDIR(st.st_mode)) ? 0 : -1;
}

static int a1_mkdir_parent(const char *path)
{
    const char *slash = strrchr(path, '/');
    if (!slash || slash == path)
        return 0;
    char dir[4096];
    size_t n = (size_t)(slash - path);
    if (n >= sizeof(dir))
        return -1;
    memcpy(dir, path, n);
    dir[n] = '\0';
    return a1_mkdir_p(dir);
}

static unsigned long a1_id_counter = 0;

/* One id per invoke: consent id, queue request id, and receipt id
 * are the same string, so shell, app, and receipt correlate. */
static void a1_new_id(char *out, size_t cap)
{
    unsigned char rnd[6] = { 0 };
    int fd = open("/dev/urandom", O_RDONLY);
    if (fd >= 0) {
        ssize_t r = read(fd, rnd, sizeof(rnd));
        (void)r;
        close(fd);
    }
    snprintf(out, cap, "a1-%02x%02x%02x%02x%02x%02x-%lu", rnd[0],
             rnd[1], rnd[2], rnd[3], rnd[4], rnd[5],
             ++a1_id_counter);
}

/* ------------------------------------------------------------------ */
/* catalog                                                             */
/* ------------------------------------------------------------------ */

struct a1_param {
    char name[64];
    char type[16];
    int required;
    int sensitive;
    long max_length; /* 0 = unset */
    int has_min, has_max;
    double min, max;
    char *describe;
    char *pattern;
    char **values; /* enum */
    size_t n_values;
    char **accept; /* file globs / mime types */
    size_t n_accept;
};

struct a1_action {
    char name[96];
    char *description;
    int declared_risk;
    int risk; /* effective: max(declared, floor) */
    int foreground;
    char *undo; /* NULL when undeclared */
    struct a1_param *params;
    size_t n_params;
};

struct a1_app {
    char id[128];
    char *description;
    char *key_id; /* signing keyId, NULL when unsigned */
    int system;
    struct a1_action *actions;
    size_t n_actions;
};

static void a1_free_strs(char **v, size_t n)
{
    if (!v)
        return;
    for (size_t i = 0; i < n; i++)
        free(v[i]);
    free(v);
}

static void a1_free_catalog(struct a1_app *apps, size_t n)
{
    if (!apps)
        return;
    for (size_t i = 0; i < n; i++) {
        free(apps[i].description);
        free(apps[i].key_id);
        for (size_t j = 0; j < apps[i].n_actions; j++) {
            struct a1_action *a = &apps[i].actions[j];
            free(a->description);
            free(a->undo);
            for (size_t k = 0; k < a->n_params; k++) {
                free(a->params[k].describe);
                free(a->params[k].pattern);
                a1_free_strs(a->params[k].values,
                             a->params[k].n_values);
                a1_free_strs(a->params[k].accept,
                             a->params[k].n_accept);
            }
            free(a->params);
        }
        free(apps[i].actions);
    }
    free(apps);
}

static const struct a1_app *a1_find_app(const struct a1_app *apps,
                                        size_t n, const char *id)
{
    for (size_t i = 0; i < n; i++)
        if (strcmp(apps[i].id, id) == 0)
            return &apps[i];
    return NULL;
}

static const struct a1_action *
a1_find_action(const struct a1_app *app, const char *name)
{
    for (size_t i = 0; i < app->n_actions; i++)
        if (strcmp(app->actions[i].name, name) == 0)
            return &app->actions[i];
    return NULL;
}

/* Word membership over a name+description, tokenised on
 * non-letters and lowercased: "delete_file" and "Delete the
 * file" both carry the token "delete". */
static int a1_text_has_word(const char *name, const char *desc,
                            const char *const *words, size_t nwords)
{
    char buf[1024];
    snprintf(buf, sizeof(buf), "%s %s", name ? name : "",
             desc ? desc : "");
    for (char *p = buf; *p; p++) {
        if (*p >= 'A' && *p <= 'Z')
            *p = (char)(*p - 'A' + 'a');
        else if (!((*p >= 'a' && *p <= 'z') ||
                   (*p >= '0' && *p <= '9')))
            *p = ' ';
    }
    char *save = NULL;
    for (char *tok = strtok_r(buf, " ", &save); tok;
         tok = strtok_r(NULL, " ", &save))
        for (size_t i = 0; i < nwords; i++)
            if (strcmp(tok, words[i]) == 0)
                return 1;
    return 0;
}

/* The daemon-side risk floor (design §5.2). Floors raise, never
 * lower; unknown semantics keep the declared risk. */
static int a1_risk_floor(const struct a1_action *a)
{
    static const char *const destructive_words[] = {
        "delete", "remove", "erase", "destroy", "wipe",
        "purge",  "uninstall", "revoke", "factory",
    };
    static const char *const money_words[] = {
        "pay", "gift", "buy", "purchase", "transfer", "charge",
        "tip", "donate", "spend", "checkout",
    };
    static const char *const sensitive_words[] = {
        "send", "post", "publish", "share", "message", "reply",
        "comment", "invite", "upload", "broadcast", "email",
        "text", "call", "live",
    };
    int floor = A1_ROUTINE;
    int has_money = 0, has_amount = 0, has_secret = 0;
    for (size_t i = 0; i < a->n_params; i++) {
        const struct a1_param *p = &a->params[i];
        if (strcmp(p->type, "money") == 0)
            has_money = 1;
        if (strcmp(p->type, "secret") == 0)
            has_secret = 1;
        if (strcmp(p->type, "number") == 0 ||
            strcmp(p->type, "money") == 0 ||
            strstr(p->name, "amount") || strstr(p->name, "coin") ||
            strstr(p->name, "price") || strstr(p->name, "cost") ||
            strstr(p->name, "total"))
            has_amount = 1;
        if (strstr(p->name, "password") ||
            strstr(p->name, "passcode") ||
            strstr(p->name, "credential") ||
            strstr(p->name, "secret"))
            has_secret = 1;
    }
    if (has_money)
        floor = A1_DESTRUCTIVE;
    if (a1_text_has_word(a->name, a->description,
                         destructive_words,
                         sizeof(destructive_words) /
                             sizeof(destructive_words[0])))
        floor = A1_DESTRUCTIVE;
    if (has_amount &&
        a1_text_has_word(a->name, a->description, money_words,
                         sizeof(money_words) /
                             sizeof(money_words[0])))
        floor = A1_DESTRUCTIVE;
    if (floor < A1_SENSITIVE &&
        (has_secret ||
         a1_text_has_word(a->name, a->description, sensitive_words,
                          sizeof(sensitive_words) /
                              sizeof(sensitive_words[0]))))
        floor = A1_SENSITIVE;
    return floor;
}

static int a1_id_valid(const char *id)
{
    if (!id || !*id || strlen(id) >= 128)
        return 0;
    for (const char *p = id; *p; p++) {
        char c = *p;
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '.' || c == '_' ||
              c == '-'))
            return 0;
    }
    if (strstr(id, "..") != NULL)
        return 0;
    return 1;
}

static char **a1_parse_str_array(const jval_t *v, size_t *out_n)
{
    *out_n = 0;
    if (!v || v->type != J_ARR)
        return NULL;
    char **arr = calloc(v->len ? v->len : 1, sizeof(char *));
    if (!arr)
        return NULL;
    for (size_t i = 0; i < v->len; i++) {
        const char *s = json_str(json_arr_get(v, i));
        if (!s)
            continue;
        arr[*out_n] = strdup(s);
        if (arr[*out_n])
            (*out_n)++;
    }
    return arr;
}

static int a1_param_type_known(const char *t)
{
    static const char *const types[] = {
        "string", "number", "boolean", "enum", "file",
        "path",   "user",   "money",   "secret",
    };
    for (size_t i = 0; i < sizeof(types) / sizeof(types[0]); i++)
        if (strcmp(t, types[i]) == 0)
            return 1;
    return 0;
}

/* Parse one param spec. Returns 0 on success, -1 when the spec is
 * malformed (the whole action is then skipped: a broken
 * declaration must not become a callable action). */
static int a1_parse_param(const char *name, const jval_t *spec,
                          struct a1_param *out)
{
    memset(out, 0, sizeof(*out));
    if (!spec || spec->type != J_OBJ || strlen(name) >= sizeof(out->name))
        return -1;
    const char *type = json_str(json_obj_get(spec, "type"));
    if (!type || !a1_param_type_known(type))
        return -1;
    snprintf(out->name, sizeof(out->name), "%s", name);
    snprintf(out->type, sizeof(out->type), "%s", type);
    out->required = json_bool(json_obj_get(spec, "required"), 0);
    out->sensitive = json_bool(json_obj_get(spec, "sensitive"), 0) ||
                     strcmp(type, "secret") == 0;
    const jval_t *ml = json_obj_get(spec, "maxLength");
    if (ml && ml->type == J_NUM && ml->number > 0)
        out->max_length = (long)ml->number;
    const jval_t *mn = json_obj_get(spec, "min");
    if (mn && mn->type == J_NUM) {
        out->has_min = 1;
        out->min = mn->number;
    }
    const jval_t *mx = json_obj_get(spec, "max");
    if (mx && mx->type == J_NUM) {
        out->has_max = 1;
        out->max = mx->number;
    }
    const char *describe = json_str(json_obj_get(spec, "describe"));
    if (describe)
        out->describe = strdup(describe);
    const char *pattern = json_str(json_obj_get(spec, "pattern"));
    if (pattern)
        out->pattern = strdup(pattern);
    const jval_t *vals = json_obj_get(spec, "values");
    if (!vals)
        vals = json_obj_get(spec, "enum");
    out->values = a1_parse_str_array(vals, &out->n_values);
    out->accept = a1_parse_str_array(json_obj_get(spec, "accept"),
                                     &out->n_accept);
    if (strcmp(type, "enum") == 0 && out->n_values == 0)
        return -1;
    return 0;
}

static void a1_free_param_contents(struct a1_param *p)
{
    free(p->describe);
    free(p->pattern);
    a1_free_strs(p->values, p->n_values);
    a1_free_strs(p->accept, p->n_accept);
    memset(p, 0, sizeof(*p));
}

/* Parse one action declaration. -1 = skip this action. */
static int a1_parse_action(const jval_t *spec, struct a1_action *out)
{
    memset(out, 0, sizeof(*out));
    if (!spec || spec->type != J_OBJ)
        return -1;
    const char *name = json_str(json_obj_get(spec, "name"));
    if (!name || !*name || strlen(name) >= sizeof(out->name))
        return -1;
    for (const char *p = name; *p; p++) {
        char c = *p;
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '_' || c == '-' ||
              c == '.'))
            return -1;
    }
    int risk = a1_risk_parse(json_str(json_obj_get(spec, "risk")));
    if (risk < 0)
        return -1;
    snprintf(out->name, sizeof(out->name), "%s", name);
    const char *desc = json_str(json_obj_get(spec, "description"));
    out->description = strdup(desc ? desc : "");
    out->declared_risk = risk;
    out->foreground = json_bool(json_obj_get(spec, "foreground"), 0);
    const char *undo = json_str(json_obj_get(spec, "undo"));
    if (undo && *undo)
        out->undo = strdup(undo);
    /* Params: the manifest map form {name: spec} (design §4.1);
     * the array form [{name, ...spec}] is accepted too so an
     * extractor change cannot silently empty the catalog. */
    const jval_t *params = json_obj_get(spec, "params");
    size_t cap = 0;
    if (params && params->type == J_OBJ)
        cap = params->len;
    else if (params && params->type == J_ARR)
        cap = params->len;
    if (cap > A1_MAX_PARAMS) {
        free(out->description);
        free(out->undo);
        memset(out, 0, sizeof(*out));
        return -1;
    }
    out->params = calloc(cap ? cap : 1, sizeof(struct a1_param));
    if (!out->params) {
        free(out->description);
        free(out->undo);
        memset(out, 0, sizeof(*out));
        return -1;
    }
    for (size_t i = 0; i < cap; i++) {
        const char *pname;
        const jval_t *pspec;
        if (params->type == J_OBJ) {
            pname = params->keys[i];
            pspec = params->items[i];
        } else {
            pspec = params->items[i];
            pname = json_str(json_obj_get(pspec, "name"));
            if (!pname)
                goto bad;
        }
        if (a1_parse_param(pname, pspec,
                           &out->params[out->n_params]) != 0)
            goto bad;
        out->n_params++;
    }
    {
        int floor = a1_risk_floor(out);
        out->risk = out->declared_risk > floor ? out->declared_risk
                                               : floor;
    }
    return 0;
bad:
    for (size_t i = 0; i < out->n_params; i++)
        a1_free_param_contents(&out->params[i]);
    free(out->params);
    free(out->description);
    free(out->undo);
    memset(out, 0, sizeof(*out));
    return -1;
}

static int a1_cmp_app(const void *a, const void *b)
{
    return strcmp(((const struct a1_app *)a)->id,
                  ((const struct a1_app *)b)->id);
}

static int a1_cmp_strp(const void *a, const void *b)
{
    return strcmp(*(char *const *)a, *(char *const *)b);
}

/* Scan the installed-apps directory and build the catalog fresh.
 * Called per use (invoke, ACTIONS, catalog line, grant read) so
 * installs/updates/uninstalls are seen without a daemon restart
 * and a grant is always re-validated against what is installed
 * now. Apps with no agent block are simply not in the catalog.
 * Returns the app count; *out is malloc'd (a1_free_catalog). */
static size_t a1_load_catalog(struct a1_app **out)
{
    *out = NULL;
    DIR *d = opendir(g_apps_dir);
    if (!d)
        return 0;
    char **dirs = NULL;
    size_t ndirs = 0, capdirs = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] == '.')
            continue;
        if (ndirs == capdirs) {
            capdirs = capdirs ? capdirs * 2 : 32;
            char **nd = realloc(dirs, capdirs * sizeof(char *));
            if (!nd)
                break;
            dirs = nd;
        }
        dirs[ndirs] = strdup(de->d_name);
        if (dirs[ndirs])
            ndirs++;
    }
    closedir(d);
    if (ndirs > 1)
        qsort(dirs, ndirs, sizeof(char *), a1_cmp_strp);

    struct a1_app *apps = calloc(A1_MAX_APPS, sizeof(struct a1_app));
    if (!apps) {
        a1_free_strs(dirs, ndirs);
        return 0;
    }
    size_t napps = 0;
    for (size_t di = 0; di < ndirs && napps < A1_MAX_APPS; di++) {
        char mpath[4096];
        snprintf(mpath, sizeof(mpath), "%s/%s/manifest.json",
                 g_apps_dir, dirs[di]);
        char *text = read_file_cap(mpath, 256 * 1024);
        if (!text)
            continue;
        char jerr[128];
        jval_t *root = json_parse(text, jerr, sizeof(jerr));
        free(text);
        if (!root || root->type != J_OBJ) {
            json_free(root);
            continue;
        }
        const jval_t *agent = json_obj_get(root, "agent");
        if (!agent || agent->type != J_OBJ) {
            json_free(root);
            continue; /* no declaration: launch-only, as before */
        }
        const char *id = json_str(json_obj_get(root, "id"));
        int system = json_bool(json_obj_get(root, "system"), 0) ||
                     json_bool(json_obj_get(root, "protected"), 0);
        if (!a1_id_valid(id)) {
            log_line("AID A1 manifest in %s has no valid id, "
                     "actions refused",
                     dirs[di]);
            json_free(root);
            continue;
        }
        if ((strncmp(id, "system.", 7) == 0 ||
             strcmp(id, "system") == 0) &&
            !system) {
            /* Reserved namespace: a non-system manifest may not
             * claim a system.* identity for its actions. */
            log_line("AID A1 app %s claims a reserved system id "
                     "without system=true, actions refused",
                     id);
            json_free(root);
            continue;
        }
        if (a1_find_app(apps, napps, id)) {
            log_line("AID A1 duplicate app id %s, later manifest "
                     "refused",
                     id);
            json_free(root);
            continue;
        }
        const jval_t *sdk = json_obj_get(agent, "sdk");
        if (!sdk || sdk->type != J_NUM || (long)sdk->number != 1) {
            log_line("AID A1 app %s agent sdk unsupported, "
                     "actions refused",
                     id);
            json_free(root);
            continue;
        }
        const jval_t *actions = json_obj_get(agent, "actions");
        if (!actions || actions->type != J_ARR) {
            json_free(root);
            continue;
        }
        struct a1_app *app = &apps[napps];
        memset(app, 0, sizeof(*app));
        snprintf(app->id, sizeof(app->id), "%s", id);
        app->system = system;
        const char *desc =
            json_str(json_obj_get(agent, "description"));
        if (!desc)
            desc = json_str(json_obj_get(root, "name"));
        app->description = strdup(desc ? desc : id);
        const jval_t *sig = json_obj_get(root, "signature");
        const char *key_id =
            sig ? json_str(json_obj_get(sig, "keyId")) : NULL;
        if (key_id && *key_id)
            app->key_id = strdup(key_id);
        size_t acap = actions->len > A1_MAX_ACTIONS
                          ? A1_MAX_ACTIONS
                          : actions->len;
        app->actions = calloc(acap ? acap : 1,
                              sizeof(struct a1_action));
        if (!app->actions) {
            free(app->description);
            free(app->key_id);
            memset(app, 0, sizeof(*app));
            json_free(root);
            continue;
        }
        for (size_t i = 0; i < acap; i++) {
            struct a1_action act;
            if (a1_parse_action(json_arr_get(actions, i), &act) != 0) {
                log_line("AID A1 app %s has a malformed action "
                         "declaration, skipped",
                         id);
                continue;
            }
            if (a1_find_action(app, act.name)) {
                log_line("AID A1 app %s declares %s twice, "
                         "duplicate skipped",
                         id, act.name);
                /* Free the duplicate's contents. */
                struct a1_app tmp;
                memset(&tmp, 0, sizeof(tmp));
                tmp.actions = &act;
                tmp.n_actions = 1;
                /* a1_free_catalog frees tmp.actions itself, so
                 * hand it a heap copy. */
                struct a1_action *heap = malloc(sizeof(act));
                if (heap) {
                    *heap = act;
                    tmp.actions = heap;
                    a1_free_catalog(&tmp, 1);
                }
                continue;
            }
            app->actions[app->n_actions++] = act;
        }
        json_free(root);
        if (app->n_actions == 0) {
            free(app->description);
            free(app->key_id);
            free(app->actions);
            memset(app, 0, sizeof(*app));
            continue;
        }
        napps++;
    }
    a1_free_strs(dirs, ndirs);
    if (napps > 1)
        qsort(apps, napps, sizeof(struct a1_app), a1_cmp_app);
    *out = apps;
    return napps;
}

/* ------------------------------------------------------------------ */
/* per-app action grants                                               */
/* ------------------------------------------------------------------ */

/* One stored grant decision. action "*" is the app+tier switch
 * (Settings); a named action is an "always allow" (or never)
 * recorded for that action, from a consent card or GRANT. */
struct a1_grant {
    char app[128];
    char action[96];
    int tier;
    char mode[16]; /* on | always | ask | never */
    char *key_id;  /* signing identity at grant time, or NULL */
};

static void a1_free_grants(struct a1_grant *g, size_t n)
{
    if (!g)
        return;
    for (size_t i = 0; i < n; i++)
        free(g[i].key_id);
    free(g);
}

static int a1_mode_valid(int tier, const char *mode)
{
    if (strcmp(mode, "ask") == 0 || strcmp(mode, "never") == 0)
        return 1;
    if (strcmp(mode, "on") == 0)
        return tier == A1_ROUTINE;
    if (strcmp(mode, "always") == 0)
        return tier != A1_DESTRUCTIVE; /* destructive: no always */
    return 0;
}

/* Load the per-app grants, re-validating every entry against the
 * catalog as installed NOW: unknown app, unknown action, bad
 * tier/mode, destructive-always, and entries whose signing keyId
 * no longer matches the app (key continuity break = new app,
 * grants reset) are dropped. A missing file is the defaults; a
 * corrupt file is also the defaults (ask), never "always" —
 * reload never fails open. Returns the entry count. */
static size_t a1_load_grants(const struct a1_app *apps, size_t napps,
                             struct a1_grant **out)
{
    *out = NULL;
    char *text = read_file_cap(g_action_grants_path, 256 * 1024);
    if (!text)
        return 0;
    char jerr[128];
    jval_t *root = json_parse(text, jerr, sizeof(jerr));
    free(text);
    if (!root || root->type != J_OBJ) {
        log_line("AID A1 action grants unreadable, defaults in "
                 "force (ask)");
        json_free(root);
        return 0;
    }
    const jval_t *arr = json_obj_get(root, "grants");
    if (!arr || arr->type != J_ARR) {
        json_free(root);
        return 0;
    }
    struct a1_grant *grants =
        calloc(arr->len ? arr->len : 1, sizeof(struct a1_grant));
    if (!grants) {
        json_free(root);
        return 0;
    }
    size_t n = 0;
    for (size_t i = 0; i < arr->len; i++) {
        const jval_t *e = json_arr_get(arr, i);
        if (!e || e->type != J_OBJ)
            continue;
        const char *app_id = json_str(json_obj_get(e, "app"));
        const char *action = json_str(json_obj_get(e, "action"));
        const char *mode = json_str(json_obj_get(e, "mode"));
        int tier = a1_risk_parse(json_str(json_obj_get(e, "tier")));
        const char *key_id = json_str(json_obj_get(e, "keyId"));
        if (!app_id || !action || !mode || tier < 0 ||
            !a1_mode_valid(tier, mode))
            continue;
        const struct a1_app *app = a1_find_app(apps, napps, app_id);
        if (!app)
            continue; /* uninstalled since the grant: dropped */
        if (strcmp(action, "*") != 0 &&
            !a1_find_action(app, action))
            continue;
        /* Key continuity: a grant recorded under one signing
         * identity does not carry to another. */
        if ((key_id == NULL) != (app->key_id == NULL))
            continue;
        if (key_id && strcmp(key_id, app->key_id) != 0)
            continue;
        struct a1_grant *g = &grants[n];
        memset(g, 0, sizeof(*g));
        snprintf(g->app, sizeof(g->app), "%s", app_id);
        snprintf(g->action, sizeof(g->action), "%s", action);
        snprintf(g->mode, sizeof(g->mode), "%s", mode);
        g->tier = tier;
        if (key_id)
            g->key_id = strdup(key_id);
        n++;
    }
    json_free(root);
    *out = grants;
    return n;
}

static int a1_save_grants(const struct a1_grant *grants, size_t n)
{
    struct a1_sb sb = { 0 };
    a1_sb_add(&sb, "{\"version\":1,\"grants\":[");
    for (size_t i = 0; i < n; i++) {
        if (i)
            a1_sb_add(&sb, ",");
        a1_sb_add(&sb, "{\"app\":");
        a1_sb_json_str(&sb, grants[i].app);
        a1_sb_add(&sb, ",\"action\":");
        a1_sb_json_str(&sb, grants[i].action);
        a1_sb_add(&sb, ",\"tier\":");
        a1_sb_json_str(&sb, a1_risk_names[grants[i].tier]);
        a1_sb_add(&sb, ",\"mode\":");
        a1_sb_json_str(&sb, grants[i].mode);
        if (grants[i].key_id) {
            a1_sb_add(&sb, ",\"keyId\":");
            a1_sb_json_str(&sb, grants[i].key_id);
        }
        a1_sb_add(&sb, "}");
    }
    a1_sb_add(&sb, "]}\n");
    char *text = a1_sb_finish(&sb);
    if (!text)
        return -1;
    a1_mkdir_parent(g_action_grants_path);
    int rc = write_file_atomic(g_action_grants_path, text);
    free(text);
    return rc;
}

/* Effective mode for one action: exact app+action entry wins,
 * then the app+tier switch, then the default (routine on,
 * sensitive ask, destructive ask). An entry recorded at a lower
 * tier than the action's current effective risk does not apply —
 * a risk raise re-asks. */
static const char *a1_effective_mode(const struct a1_grant *grants,
                                     size_t n, const char *app_id,
                                     const char *action, int risk)
{
    const char *tier_mode = NULL;
    for (size_t i = 0; i < n; i++) {
        if (strcmp(grants[i].app, app_id) != 0 ||
            grants[i].tier != risk)
            continue;
        if (strcmp(grants[i].action, action) == 0)
            return grants[i].mode;
        if (strcmp(grants[i].action, "*") == 0)
            tier_mode = grants[i].mode;
    }
    if (tier_mode)
        return tier_mode;
    return risk == A1_ROUTINE ? "on" : "ask";
}

/* God Mode auto-sensitive: only when God Mode is on AND the
 * marker carries god_auto_sensitive true. Default off, separate
 * from God Mode itself (design §5.3). */
static int a1_god_auto_sensitive(void)
{
    if (!g_god_mode)
        return 0;
    char *text = read_file_cap(g_god_marker_path, 4096);
    if (!text)
        return 0;
    char jerr[128];
    jval_t *root = json_parse(text, jerr, sizeof(jerr));
    free(text);
    if (!root)
        return 0;
    int on = json_bool(json_obj_get(root, "god_auto_sensitive"), 0);
    json_free(root);
    return on;
}

/* ------------------------------------------------------------------ */
/* receipts + audit                                                    */
/* ------------------------------------------------------------------ */

/* Prove the receipts file is appendable before anything runs —
 * the same fail-closed rule as the audit log. */
static int a1_receipts_probe(void)
{
    a1_mkdir_parent(g_receipts_path);
    int fd = open(g_receipts_path, O_WRONLY | O_APPEND | O_CREAT,
                  0644);
    if (fd < 0)
        return -1;
    close(fd);
    return 0;
}

static int a1_receipt_append(const char *json_line)
{
    int fd = open(g_receipts_path, O_WRONLY | O_APPEND | O_CREAT,
                  0644);
    if (fd < 0)
        return -1;
    size_t n = strlen(json_line), off = 0;
    while (off < n) {
        ssize_t w = write(fd, json_line + off, n - off);
        if (w <= 0)
            break;
        off += (size_t)w;
    }
    if (off == n) {
        ssize_t w = write(fd, "\n", 1);
        if (w != 1)
            off = 0;
    }
    close(fd);
    return off == n ? 0 : -1;
}

/* One audit line per invoke outcome. Params never appear here —
 * redaction is structural, not a filter that can miss. The line
 * carries app/action/risk/consent; god_mode is in the standard
 * audit prefix. */
static void a1_audit(const char *actor, const char *app,
                     const char *action, const char *risk,
                     const char *consent, const char *result,
                     const char *detail, int via_relay)
{
    char line[512];
    snprintf(line, sizeof(line),
             "INVOKE %s %s risk=%s consent=%s god=%s", app, action,
             risk, consent, g_god_mode ? "on" : "off");
    if (audit_append(actor, line, result, detail, via_relay) != 0)
        log_line("AID AUDIT FAIL %s %s: invoke not logged", actor,
                 line);
}

/* Replace every occurrence of each secret value in text with
 * [redacted] (result/message scrubbing: an app echoing a secret
 * param back must not land it in a receipt or observation). */
static char *a1_scrub(const char *text, char **secrets,
                      size_t n_secrets)
{
    if (!text)
        return NULL;
    char *cur = strdup(text);
    if (!cur)
        return NULL;
    for (size_t i = 0; i < n_secrets; i++) {
        const char *secret = secrets[i];
        if (!secret || strlen(secret) < 4)
            continue;
        struct a1_sb sb = { 0 };
        const char *p = cur;
        const char *hit;
        size_t slen = strlen(secret);
        while ((hit = strstr(p, secret)) != NULL) {
            a1_sb_addn(&sb, p, (size_t)(hit - p));
            a1_sb_add(&sb, "[redacted]");
            p = hit + slen;
        }
        a1_sb_add(&sb, p);
        free(cur);
        cur = a1_sb_finish(&sb);
        if (!cur)
            return NULL;
    }
    return cur;
}

/* ------------------------------------------------------------------ */
/* param validation                                                    */
/* ------------------------------------------------------------------ */

static const char *a1_basename(const char *path)
{
    const char *slash = strrchr(path, '/');
    return slash ? slash + 1 : path;
}

static int a1_suffix_match_ci(const char *s, const char *suffix)
{
    size_t ns = strlen(s), nf = strlen(suffix);
    if (nf > ns)
        return 0;
    const char *tail = s + ns - nf;
    for (size_t i = 0; i < nf; i++) {
        char a = tail[i], b = suffix[i];
        if (a >= 'A' && a <= 'Z')
            a = (char)(a - 'A' + 'a');
        if (b >= 'A' && b <= 'Z')
            b = (char)(b - 'A' + 'a');
        if (a != b)
            return 0;
    }
    return 1;
}

/* Validate one param value against its spec. 0 ok, -1 with a
 * plain reason in msg. */
static int a1_validate_value(const struct a1_param *p,
                             const jval_t *v, char *msg,
                             size_t msgcap)
{
    const char *t = p->type;
    if (strcmp(t, "boolean") == 0) {
        if (v->type != J_BOOL) {
            snprintf(msg, msgcap, "param %s must be true or false",
                     p->name);
            return -1;
        }
        return 0;
    }
    if (strcmp(t, "number") == 0) {
        if (v->type != J_NUM) {
            snprintf(msg, msgcap, "param %s must be a number",
                     p->name);
            return -1;
        }
        if (p->has_min && v->number < p->min) {
            snprintf(msg, msgcap, "param %s is below its minimum",
                     p->name);
            return -1;
        }
        if (p->has_max && v->number > p->max) {
            snprintf(msg, msgcap, "param %s is above its maximum",
                     p->name);
            return -1;
        }
        return 0;
    }
    if (strcmp(t, "money") == 0) {
        double amount;
        if (v->type == J_NUM) {
            amount = v->number;
        } else if (v->type == J_OBJ) {
            const jval_t *amt = json_obj_get(v, "amount");
            const char *cur =
                json_str(json_obj_get(v, "currency"));
            if (!amt || amt->type != J_NUM || !cur || !*cur ||
                strlen(cur) > 8) {
                snprintf(msg, msgcap,
                         "param %s must be an amount or "
                         "{amount, currency}",
                         p->name);
                return -1;
            }
            amount = amt->number;
        } else {
            snprintf(msg, msgcap, "param %s must be money",
                     p->name);
            return -1;
        }
        if (amount <= 0) {
            snprintf(msg, msgcap, "param %s must be positive",
                     p->name);
            return -1;
        }
        if (p->has_min && amount < p->min) {
            snprintf(msg, msgcap, "param %s is below its minimum",
                     p->name);
            return -1;
        }
        if (p->has_max && amount > p->max) {
            snprintf(msg, msgcap, "param %s is above its maximum",
                     p->name);
            return -1;
        }
        return 0;
    }
    /* String-shaped types: string, enum, file, path, user,
     * secret. */
    const char *s = json_str(v);
    if (!s) {
        snprintf(msg, msgcap, "param %s must be text", p->name);
        return -1;
    }
    if (p->max_length > 0 && (long)strlen(s) > p->max_length) {
        snprintf(msg, msgcap, "param %s is too long (max %ld)",
                 p->name, p->max_length);
        return -1;
    }
    if (strcmp(t, "enum") == 0) {
        for (size_t i = 0; i < p->n_values; i++)
            if (strcmp(s, p->values[i]) == 0)
                return 0;
        snprintf(msg, msgcap, "param %s is not an allowed value",
                 p->name);
        return -1;
    }
    if (strcmp(t, "path") == 0 || strcmp(t, "file") == 0) {
        if (s[0] != '/' || strchr(s, '\n') != NULL ||
            strstr(s, "/../") != NULL ||
            (strlen(s) >= 3 &&
             strcmp(s + strlen(s) - 3, "/..") == 0)) {
            snprintf(msg, msgcap,
                     "param %s must be an absolute path", p->name);
            return -1;
        }
    }
    if (strcmp(t, "file") == 0 && p->n_accept > 0) {
        /* "*.mp4"-style accepts are checked by suffix; mime
         * accepts (video/...) cannot be verified from a path
         * and are left to the app — stated, not faked. */
        int checked = 0, matched = 0;
        for (size_t i = 0; i < p->n_accept; i++) {
            const char *acc = p->accept[i];
            if (strncmp(acc, "*.", 2) == 0) {
                checked = 1;
                if (a1_suffix_match_ci(s, acc + 1))
                    matched = 1;
            }
        }
        if (checked && !matched) {
            snprintf(msg, msgcap,
                     "param %s is not an accepted file type",
                     p->name);
            return -1;
        }
    }
    if (strcmp(t, "user") == 0 && !*s) {
        snprintf(msg, msgcap, "param %s must name a user", p->name);
        return -1;
    }
    if (p->pattern) {
        regex_t re;
        if (regcomp(&re, p->pattern, REG_EXTENDED | REG_NOSUB) != 0) {
            snprintf(msg, msgcap,
                     "param %s has a broken pattern in the "
                     "manifest",
                     p->name);
            return -1;
        }
        int bad = regexec(&re, s, 0, NULL, 0) != 0;
        regfree(&re);
        if (bad) {
            snprintf(msg, msgcap, "param %s has the wrong shape",
                     p->name);
            return -1;
        }
    }
    return 0;
}

/* Serialize one param value for one of the three params views:
 * clean (what the app receives), redacted (receipt), consent
 * (what the user's card shows). Money objects are narrowed to
 * {amount, currency} in every view. */
static void a1_sb_param_value(struct a1_sb *sb,
                              const struct a1_param *p,
                              const jval_t *v, int view)
{
    /* view: 0 clean, 1 redacted, 2 consent */
    if (view == 1 && p->sensitive) {
        a1_sb_json_str(sb, "[redacted]");
        return;
    }
    if (view == 2 && strcmp(p->type, "secret") == 0) {
        a1_sb_json_str(sb, "[redacted]");
        return;
    }
    if (view == 1 &&
        (strcmp(p->type, "file") == 0 ||
         strcmp(p->type, "path") == 0) &&
        json_str(v)) {
        a1_sb_json_str(sb, a1_basename(json_str(v)));
        return;
    }
    if (strcmp(p->type, "money") == 0 && v->type == J_OBJ) {
        a1_sb_add(sb, "{\"amount\":");
        a1_sb_json_val(sb, json_obj_get(v, "amount"));
        a1_sb_add(sb, ",\"currency\":");
        a1_sb_json_val(sb, json_obj_get(v, "currency"));
        a1_sb_add(sb, "}");
        return;
    }
    a1_sb_json_val(sb, v);
}

/* Validate the invoke params against the action schema and build
 * the three views. Undeclared params are DROPPED (never routed)
 * and named in dropped_csv for the receipt — the model inventing
 * an extra field must not reach the app, but also must not fail
 * an otherwise good invoke. Secret/sensitive string values are
 * collected for result scrubbing. 0 ok, -1 invalid (msg set). */
static int a1_validate_params(const struct a1_action *act,
                              const char *params_text,
                              char **clean_json,
                              char **redacted_json,
                              char **consent_json,
                              char **dropped_csv, char ***secrets,
                              size_t *n_secrets, char *msg,
                              size_t msgcap)
{
    *clean_json = *redacted_json = *consent_json = NULL;
    *dropped_csv = NULL;
    *secrets = NULL;
    *n_secrets = 0;
    const char *text = params_text;
    while (text && (*text == ' ' || *text == '\t'))
        text++;
    jval_t *root = NULL;
    if (!text || !*text) {
        root = json_parse("{}", NULL, 0);
    } else {
        char jerr[128];
        root = json_parse(text, jerr, sizeof(jerr));
        if (!root) {
            snprintf(msg, msgcap, "params are not valid JSON: %s",
                     jerr);
            return -1;
        }
    }
    if (!root || root->type != J_OBJ) {
        snprintf(msg, msgcap, "params must be a JSON object");
        json_free(root);
        return -1;
    }
    struct a1_sb clean = { 0 }, redacted = { 0 }, consent = { 0 },
                 dropped = { 0 };
    a1_sb_add(&clean, "{");
    a1_sb_add(&redacted, "{");
    a1_sb_add(&consent, "{");
    int first = 1;
    char **secret_list = NULL;
    size_t n_secret_list = 0;
    for (size_t i = 0; i < act->n_params; i++) {
        const struct a1_param *p = &act->params[i];
        const jval_t *v = json_obj_get(root, p->name);
        if (!v) {
            if (p->required) {
                snprintf(msg, msgcap, "param %s is required",
                         p->name);
                goto fail;
            }
            continue;
        }
        if (a1_validate_value(p, v, msg, msgcap) != 0)
            goto fail;
        if (!first) {
            a1_sb_add(&clean, ",");
            a1_sb_add(&redacted, ",");
            a1_sb_add(&consent, ",");
        }
        first = 0;
        a1_sb_json_str(&clean, p->name);
        a1_sb_add(&clean, ":");
        a1_sb_param_value(&clean, p, v, 0);
        a1_sb_json_str(&redacted, p->name);
        a1_sb_add(&redacted, ":");
        a1_sb_param_value(&redacted, p, v, 1);
        a1_sb_json_str(&consent, p->name);
        a1_sb_add(&consent, ":");
        a1_sb_param_value(&consent, p, v, 2);
        if (p->sensitive && json_str(v)) {
            char **nl = realloc(
                secret_list, (n_secret_list + 1) * sizeof(char *));
            if (nl) {
                secret_list = nl;
                secret_list[n_secret_list] = strdup(json_str(v));
                if (secret_list[n_secret_list])
                    n_secret_list++;
            }
        }
    }
    for (size_t i = 0; i < root->len; i++) {
        const char *key = root->keys[i];
        int declared = 0;
        for (size_t j = 0; j < act->n_params; j++)
            if (strcmp(act->params[j].name, key) == 0)
                declared = 1;
        if (declared)
            continue;
        if (dropped.len)
            a1_sb_add(&dropped, ",");
        /* Sanitize the dropped name for the receipt CSV. */
        for (const char *p = key; *p; p++) {
            char c = *p;
            int ok = (c >= 'a' && c <= 'z') ||
                     (c >= 'A' && c <= 'Z') ||
                     (c >= '0' && c <= '9') || c == '_' ||
                     c == '-' || c == '.';
            char one[2] = { ok ? c : '?', '\0' };
            a1_sb_add(&dropped, one);
        }
    }
    a1_sb_add(&clean, "}");
    a1_sb_add(&redacted, "}");
    a1_sb_add(&consent, "}");
    json_free(root);
    *clean_json = a1_sb_finish(&clean);
    *redacted_json = a1_sb_finish(&redacted);
    *consent_json = a1_sb_finish(&consent);
    *dropped_csv = a1_sb_finish(&dropped);
    *secrets = secret_list;
    *n_secrets = n_secret_list;
    if (!*clean_json || !*redacted_json || !*consent_json) {
        snprintf(msg, msgcap, "out of memory");
        return -1;
    }
    return 0;
fail:
    free(clean.buf);
    free(redacted.buf);
    free(consent.buf);
    free(dropped.buf);
    a1_free_strs(secret_list, n_secret_list);
    json_free(root);
    return -1;
}

/* ------------------------------------------------------------------ */
/* pending consents + routing                                          */
/* ------------------------------------------------------------------ */

/* One invoke in flight or parked for consent. The immediate path
 * builds one on the stack; the consent path keeps one in
 * g_a1_pending until the shell answers, it times out, or the
 * device locks. */
struct a1_pending {
    int used;
    char id[96];
    char *app;
    char *action;
    char *description;
    char *undo;
    char *key_id;
    char *actor;
    char *params_json;     /* clean, what the app receives */
    char *params_redacted; /* receipt view */
    char *params_consent;  /* consent-card view */
    char *dropped_csv;
    char **secrets;
    size_t n_secrets;
    int risk;
    int declared_risk;
    int foreground;
    int is_state;
    int via_relay;
    int stage; /* 0 awaiting answer, 1 awaiting God confirm */
    double deadline_mono;
};

static struct a1_pending g_a1_pending[A1_MAX_PENDING];

static void a1_pending_clear(struct a1_pending *p)
{
    free(p->app);
    free(p->action);
    free(p->description);
    free(p->undo);
    free(p->key_id);
    free(p->actor);
    free(p->params_json);
    free(p->params_redacted);
    free(p->params_consent);
    free(p->dropped_csv);
    a1_free_strs(p->secrets, p->n_secrets);
    memset(p, 0, sizeof(*p));
}

static struct a1_pending *a1_pending_find(const char *id)
{
    for (int i = 0; i < A1_MAX_PENDING; i++)
        if (g_a1_pending[i].used &&
            strcmp(g_a1_pending[i].id, id) == 0)
            return &g_a1_pending[i];
    return NULL;
}

/* Record the outcome: one audit line + one receipt. result_json
 * is scrubbed of secret values before it lands anywhere. */
static void a1_record(struct a1_pending *p, const char *consent,
                      int ok, const char *code, const char *message,
                      const char *result_json)
{
    char *scrubbed_msg = a1_scrub(message ? message : "", p->secrets,
                                  p->n_secrets);
    char *scrubbed_result =
        result_json ? a1_scrub(result_json, p->secrets,
                               p->n_secrets)
                    : NULL;
    const char *audit_result =
        ok ? "OK"
           : (strcmp(code, "consent_denied") == 0 ||
                      strcmp(code, "consent_timeout") == 0 ||
                      strcmp(code, "consent_locked") == 0 ||
                      strcmp(code, "grant_denied") == 0 ||
                      strcmp(code, "grant_never") == 0 ||
                      strcmp(code, "unknown_app") == 0 ||
                      strcmp(code, "unknown_action") == 0 ||
                      strcmp(code, "invalid_params") == 0
                  ? "DENIED"
                  : "FAILED");
    char detail[512];
    snprintf(detail, sizeof(detail), "%s %s", code,
             scrubbed_msg ? scrubbed_msg : "");
    a1_audit(p->actor, p->app, p->action,
             p->risk >= 0 ? a1_risk_names[p->risk] : "unknown",
             consent, audit_result, detail, p->via_relay);

    char ts[32];
    audit_timestamp(ts, sizeof(ts));
    struct a1_sb sb = { 0 };
    a1_sb_add(&sb, "{\"id\":");
    a1_sb_json_str(&sb, p->id);
    a1_sb_add(&sb, ",\"ts\":");
    a1_sb_json_str(&sb, ts);
    a1_sb_add(&sb, ",\"app\":");
    a1_sb_json_str(&sb, p->app);
    a1_sb_add(&sb, ",\"action\":");
    a1_sb_json_str(&sb, p->action);
    a1_sb_add(&sb, ",\"description\":");
    a1_sb_json_str(&sb, p->description ? p->description : "");
    a1_sb_add(&sb, ",\"risk\":");
    a1_sb_json_str(&sb,
                   p->risk >= 0 ? a1_risk_names[p->risk] : "unknown");
    a1_sb_add(&sb, ",\"declaredRisk\":");
    a1_sb_json_str(&sb, p->declared_risk >= 0
                            ? a1_risk_names[p->declared_risk]
                            : "unknown");
    a1_sb_add(&sb, ",\"consent\":");
    a1_sb_json_str(&sb, consent);
    a1_sb_fmt(&sb, ",\"god\":%s", g_god_mode ? "true" : "false");
    a1_sb_fmt(&sb, ",\"ok\":%s", ok ? "true" : "false");
    a1_sb_add(&sb, ",\"code\":");
    a1_sb_json_str(&sb, code);
    a1_sb_add(&sb, ",\"message\":");
    a1_sb_json_str(&sb, scrubbed_msg ? scrubbed_msg : "");
    a1_sb_add(&sb, ",\"params\":");
    a1_sb_add(&sb, p->params_redacted ? p->params_redacted : "{}");
    a1_sb_add(&sb, ",\"dropped\":[");
    if (p->dropped_csv && *p->dropped_csv) {
        char *copy = strdup(p->dropped_csv);
        char *save = NULL;
        int first = 1;
        for (char *tok = strtok_r(copy, ",", &save); tok;
             tok = strtok_r(NULL, ",", &save)) {
            if (!first)
                a1_sb_add(&sb, ",");
            first = 0;
            a1_sb_json_str(&sb, tok);
        }
        free(copy);
    }
    a1_sb_add(&sb, "],\"undo\":");
    if (p->undo)
        a1_sb_json_str(&sb, p->undo);
    else
        a1_sb_add(&sb, "null");
    a1_sb_add(&sb, ",\"actor\":");
    a1_sb_json_str(&sb, p->actor);
    if (scrubbed_result) {
        a1_sb_add(&sb, ",\"result\":");
        a1_sb_add(&sb, scrubbed_result);
    }
    a1_sb_add(&sb, "}");
    char *line = a1_sb_finish(&sb);
    if (line) {
        if (a1_receipt_append(line) != 0)
            log_line("AID A1 receipt write failed for %s %s",
                     p->app, p->action);
        free(line);
    }
    free(scrubbed_msg);
    free(scrubbed_result);
}

/* Route one approved invoke to the app through the file queue
 * and wait for its answer. Returns 0 with *result_json set, or
 * -1 with code/message. The request file is removed on timeout
 * so a late-starting app does not execute a step the user was
 * already told timed out (an app that already read it can still
 * finish — its receipt says timeout, honestly). */
static int a1_route(struct a1_pending *p, char **result_json,
                    char *code, size_t codecap, char *msg,
                    size_t msgcap)
{
    *result_json = NULL;
    char req_dir[4096], res_dir[4096], req_path[4096],
        res_path[4096];
    snprintf(req_dir, sizeof(req_dir), "%s/requests", g_action_dir);
    snprintf(res_dir, sizeof(res_dir), "%s/results", g_action_dir);
    snprintf(req_path, sizeof(req_path), "%.3900s/%s.json", req_dir,
             p->id);
    snprintf(res_path, sizeof(res_path), "%.3900s/%s.json", res_dir,
             p->id);
    if (a1_mkdir_p(req_dir) != 0 || a1_mkdir_p(res_dir) != 0) {
        snprintf(code, codecap, "queue_unavailable");
        snprintf(msg, msgcap, "action queue directory unavailable");
        return -1;
    }
    char ts[32];
    audit_timestamp(ts, sizeof(ts));
    struct a1_sb sb = { 0 };
    a1_sb_add(&sb, "{\"id\":");
    a1_sb_json_str(&sb, p->id);
    a1_sb_add(&sb, ",\"appId\":");
    a1_sb_json_str(&sb, p->app);
    a1_sb_add(&sb, ",\"action\":");
    a1_sb_json_str(&sb, p->action);
    a1_sb_add(&sb, ",\"params\":");
    a1_sb_add(&sb, p->params_json ? p->params_json : "{}");
    a1_sb_add(&sb, ",\"consentId\":");
    a1_sb_json_str(&sb, p->id);
    a1_sb_add(&sb, ",\"ts\":");
    a1_sb_json_str(&sb, ts);
    a1_sb_add(&sb, "}\n");
    char *req = a1_sb_finish(&sb);
    if (!req || write_file_atomic(req_path, req) != 0) {
        free(req);
        snprintf(code, codecap, "queue_unavailable");
        snprintf(msg, msgcap, "could not queue the action request");
        return -1;
    }
    free(req);
    unlink(res_path); /* no stale answer for a fresh id */

    double timeout_s = a1_env_double("SEVYN_AI_ACTION_TIMEOUT_S",
                                     30.0, 0.05, 600.0);
    double grace_ms = a1_env_double(
        "SEVYN_AI_ACTION_LAUNCH_GRACE_MS", 500.0, 0.0, 10000.0);
    double start = a1_now_mono();
    double deadline = start + timeout_s;
    int launched = 0;
    char launch_err[256] = "";
    if (p->foreground) {
        char verb[256];
        snprintf(verb, sizeof(verb), "LAUNCH %s", p->app);
        if (appd_call(verb, launch_err, sizeof(launch_err)) != 0)
            log_line("AID A1 launch %s failed: %s (still waiting "
                     "for a result)",
                     p->app, launch_err);
        launched = 1;
    }
    for (;;) {
        struct stat st;
        if (stat(res_path, &st) == 0 && S_ISREG(st.st_mode)) {
            if (st.st_size > (off_t)A1_RESULT_CAP) {
                unlink(req_path);
                unlink(res_path);
                snprintf(code, codecap, "result_too_large");
                snprintf(msg, msgcap,
                         "the app returned an oversized result");
                return -1;
            }
            char *text = read_file_cap(res_path, A1_RESULT_CAP);
            if (text) {
                char jerr[128];
                jval_t *root = json_parse(text, jerr, sizeof(jerr));
                if (root && root->type == J_OBJ) {
                    const jval_t *okv = json_obj_get(root, "ok");
                    int ok = okv && okv->type == J_BOOL &&
                             okv->boolean;
                    int has_ok = okv && okv->type == J_BOOL;
                    if (has_ok && ok) {
                        struct a1_sb rsb = { 0 };
                        a1_sb_json_val(
                            &rsb, json_obj_get(root, "result"));
                        *result_json = a1_sb_finish(&rsb);
                        json_free(root);
                        free(text);
                        unlink(req_path);
                        unlink(res_path);
                        if (!*result_json) {
                            snprintf(code, codecap, "out_of_memory");
                            snprintf(msg, msgcap, "out of memory");
                            return -1;
                        }
                        return 0;
                    }
                    if (has_ok && !ok) {
                        const jval_t *err =
                            json_obj_get(root, "error");
                        const char *ecode = err ? json_str(json_obj_get(
                                                      err, "code"))
                                                : NULL;
                        const char *emsg = err ? json_str(json_obj_get(
                                                     err, "message"))
                                               : NULL;
                        snprintf(code, codecap, "%s",
                                 ecode && *ecode ? ecode
                                                 : "app_error");
                        snprintf(msg, msgcap, "%s",
                                 emsg && *emsg
                                     ? emsg
                                     : "the app reported an error");
                        json_free(root);
                        free(text);
                        unlink(req_path);
                        unlink(res_path);
                        return -1;
                    }
                }
                json_free(root);
                free(text);
                /* Unparseable so far: the SDK may still be
                 * writing. Keep waiting until the deadline,
                 * then call it what it is. */
            }
        }
        double now = a1_now_mono();
        if (!launched && (now - start) * 1000.0 >= grace_ms) {
            /* No answer from a running app: launch it (appd
             * LAUNCH raises a running app, which is why the
             * grace poll comes first for background actions). */
            char verb[256];
            snprintf(verb, sizeof(verb), "LAUNCH %s", p->app);
            if (appd_call(verb, launch_err,
                          sizeof(launch_err)) != 0)
                log_line("AID A1 launch %s failed: %s (still "
                         "waiting for a result)",
                         p->app, launch_err);
            launched = 1;
        }
        if (now >= deadline) {
            int had_result_file = access(res_path, F_OK) == 0;
            unlink(req_path);
            unlink(res_path);
            if (had_result_file) {
                snprintf(code, codecap, "bad_result");
                snprintf(msg, msgcap,
                         "the app returned a malformed result");
            } else {
                snprintf(code, codecap, "timeout");
                snprintf(msg, msgcap,
                         "%s did not answer in %.0fs%s%s", p->app,
                         timeout_s,
                         launch_err[0] ? " (launch: " : "",
                         launch_err[0] ? launch_err : "");
                if (launch_err[0]) {
                    size_t n = strlen(msg);
                    if (n + 2 < msgcap)
                        snprintf(msg + n, msgcap - n, ")");
                }
            }
            return -1;
        }
        struct timespec nap = { .tv_sec = 0,
                                .tv_nsec = 25 * 1000 * 1000 };
        nanosleep(&nap, NULL);
    }
}

/* Execute an approved invoke and record it. Fills the outcome
 * fields the caller formats (OBSERVE line or control reply). */
struct a1_outcome {
    int outcome; /* 1 ok, 0 denied, -1 failed, 2 consent parked */
    char id[96];
    char code[64];
    char message[512];
    char *result_json; /* malloc'd, ok only */
    int risk;
};

static void a1_execute(struct a1_pending *p, const char *consent,
                       struct a1_outcome *out)
{
    memset(out, 0, sizeof(*out));
    snprintf(out->id, sizeof(out->id), "%s", p->id);
    out->risk = p->risk;
    char *result = NULL;
    char code[64] = "", msg[512] = "";
    if (a1_route(p, &result, code, sizeof(code), msg,
                 sizeof(msg)) == 0) {
        out->outcome = 1;
        snprintf(out->code, sizeof(out->code), "ok");
        out->result_json = a1_scrub(result, p->secrets,
                                    p->n_secrets);
        a1_record(p, consent, 1, "ok", "", result);
        free(result);
    } else {
        out->outcome = -1;
        snprintf(out->code, sizeof(out->code), "%s", code);
        char *scrubbed = a1_scrub(msg, p->secrets, p->n_secrets);
        snprintf(out->message, sizeof(out->message), "%s",
                 scrubbed ? scrubbed : msg);
        free(scrubbed);
        a1_record(p, consent, 0, code, msg, NULL);
    }
    log_line("AID A1 INVOKE %s %s risk=%s consent=%s -> %s",
             p->app, p->action,
             p->risk >= 0 ? a1_risk_names[p->risk] : "unknown",
             consent, out->code);
}

/* The invoke core, shared by the backend INVOKE/STATE lines and
 * the control-socket INVOKE/STATE verbs — same checks either
 * way. actor names the proposer for audit/receipts (the backend
 * id, or "control"). */
static void a1_invoke_core(const char *app_id,
                           const char *action_name,
                           const char *params_text, int is_state,
                           const char *actor, int via_relay,
                           struct a1_outcome *out)
{
    memset(out, 0, sizeof(*out));
    out->risk = -1;
    struct a1_pending p;
    memset(&p, 0, sizeof(p));
    a1_new_id(p.id, sizeof(p.id));
    snprintf(out->id, sizeof(out->id), "%s", p.id);
    p.app = strdup(app_id);
    p.action = strdup(action_name);
    p.actor = strdup(actor);
    p.is_state = is_state;
    p.via_relay = via_relay;
    p.risk = -1;
    p.declared_risk = -1;
    p.params_redacted = strdup("{}");

    /* Fail-closed, like every action: no audit or no receipts,
     * no invoke. (run_one_action already probed the audit log;
     * the control path reaches here directly.) */
    if (audit_probe() != 0) {
        out->outcome = -1;
        snprintf(out->code, sizeof(out->code), "audit_unavailable");
        snprintf(out->message, sizeof(out->message),
                 "audit log unavailable");
        log_line("AID AUDIT FAIL %s INVOKE %s %s: audit log "
                 "unavailable",
                 actor, app_id, action_name);
        a1_pending_clear(&p);
        return;
    }
    if (a1_receipts_probe() != 0) {
        out->outcome = -1;
        snprintf(out->code, sizeof(out->code),
                 "receipts_unavailable");
        snprintf(out->message, sizeof(out->message),
                 "receipts file unavailable");
        a1_audit(actor, app_id, action_name, "unknown", "none",
                 "FAILED", "receipts_unavailable", via_relay);
        a1_pending_clear(&p);
        return;
    }

    struct a1_app *apps = NULL;
    size_t napps = a1_load_catalog(&apps);
    const struct a1_app *app = a1_find_app(apps, napps, app_id);
    if (!app) {
        out->outcome = 0;
        snprintf(out->code, sizeof(out->code), "unknown_app");
        snprintf(out->message, sizeof(out->message),
                 "no installed app %s declares typed actions",
                 app_id);
        a1_record(&p, "none", 0, out->code, out->message, NULL);
        a1_free_catalog(apps, napps);
        a1_pending_clear(&p);
        return;
    }
    if (app->key_id)
        p.key_id = strdup(app->key_id);

    /* STATE is a routine pseudo-action through the same path. */
    struct a1_action state_action;
    const struct a1_action *act;
    if (is_state) {
        memset(&state_action, 0, sizeof(state_action));
        snprintf(state_action.name, sizeof(state_action.name),
                 "__state");
        state_action.description = (char *)"Read the app's state";
        state_action.declared_risk = A1_ROUTINE;
        state_action.risk = A1_ROUTINE;
        act = &state_action;
    } else {
        act = a1_find_action(app, action_name);
    }
    if (!act) {
        out->outcome = 0;
        snprintf(out->code, sizeof(out->code), "unknown_action");
        snprintf(out->message, sizeof(out->message),
                 "%s does not declare an action %s", app_id,
                 action_name);
        a1_record(&p, "none", 0, out->code, out->message, NULL);
        a1_free_catalog(apps, napps);
        a1_pending_clear(&p);
        return;
    }
    p.risk = act->risk;
    p.declared_risk = act->declared_risk;
    p.foreground = act->foreground;
    p.description = strdup(act->description ? act->description : "");
    if (act->undo)
        p.undo = strdup(act->undo);
    out->risk = p.risk;

    char vmsg[256] = "";
    char *clean = NULL, *redacted = NULL, *consent_json = NULL,
         *dropped = NULL;
    char **secrets = NULL;
    size_t n_secrets = 0;
    if (a1_validate_params(act, params_text, &clean, &redacted,
                           &consent_json, &dropped, &secrets,
                           &n_secrets, vmsg, sizeof(vmsg)) != 0) {
        out->outcome = 0;
        snprintf(out->code, sizeof(out->code), "invalid_params");
        snprintf(out->message, sizeof(out->message), "%s", vmsg);
        a1_record(&p, "none", 0, out->code, out->message, NULL);
        a1_free_catalog(apps, napps);
        a1_pending_clear(&p);
        return;
    }
    p.params_json = clean;
    free(p.params_redacted);
    p.params_redacted = redacted;
    p.params_consent = consent_json;
    p.dropped_csv = dropped;
    p.secrets = secrets;
    p.n_secrets = n_secrets;

    /* Tier permission in the grant file: which tiers are
     * reachable at all. Consent and per-app grants sit on top. */
    char perm[64];
    snprintf(perm, sizeof(perm), "action.invoke.%s",
             a1_risk_names[p.risk]);
    if (!grant_has(perm)) {
        out->outcome = 0;
        snprintf(out->code, sizeof(out->code), "grant_denied");
        snprintf(out->message, sizeof(out->message),
                 "the AI grant does not allow %s actions",
                 a1_risk_names[p.risk]);
        a1_record(&p, "none", 0, out->code, out->message, NULL);
        a1_free_catalog(apps, napps);
        a1_pending_clear(&p);
        return;
    }

    struct a1_grant *grants = NULL;
    size_t ngrants = a1_load_grants(apps, napps, &grants);
    const char *mode = a1_effective_mode(grants, ngrants, app_id,
                                         action_name, p.risk);
    char mode_copy[16];
    snprintf(mode_copy, sizeof(mode_copy), "%s", mode);
    a1_free_grants(grants, ngrants);
    a1_free_catalog(apps, napps);

    if (strcmp(mode_copy, "never") == 0) {
        out->outcome = 0;
        snprintf(out->code, sizeof(out->code), "grant_never");
        snprintf(out->message, sizeof(out->message),
                 "you turned off %s actions for %s",
                 a1_risk_names[p.risk], app_id);
        a1_record(&p, "never", 0, out->code, out->message, NULL);
        a1_pending_clear(&p);
        return;
    }

    const char *consent_path = NULL;
    if (strcmp(mode_copy, "always") == 0)
        consent_path = "always";
    else if (strcmp(mode_copy, "on") == 0)
        consent_path = "none";
    else if (p.risk == A1_SENSITIVE && a1_god_auto_sensitive())
        consent_path = "god-auto";

    if (consent_path) {
        a1_execute(&p, consent_path, out);
        a1_pending_clear(&p);
        return;
    }

    /* Park for consent. Nothing has run; the receipt is written
     * when the shell answers, the wait times out, or the device
     * locks. */
    struct a1_pending *slot = NULL;
    for (int i = 0; i < A1_MAX_PENDING; i++)
        if (!g_a1_pending[i].used) {
            slot = &g_a1_pending[i];
            break;
        }
    if (!slot) {
        out->outcome = -1;
        snprintf(out->code, sizeof(out->code), "too_many_pending");
        snprintf(out->message, sizeof(out->message),
                 "too many actions are already waiting for consent");
        a1_record(&p, "none", 0, out->code, out->message, NULL);
        a1_pending_clear(&p);
        return;
    }
    double consent_timeout = a1_env_double(
        "SEVYN_AI_CONSENT_TIMEOUT_S", 120.0, 0.05, 3600.0);
    p.used = 1;
    p.stage = 0;
    p.deadline_mono = a1_now_mono() + consent_timeout;
    *slot = p;
    out->outcome = 2;
    snprintf(out->code, sizeof(out->code), "consent_required");
    snprintf(out->message, sizeof(out->message),
             "waiting for your consent");
    log_line("AID A1 CONSENT pending id=%s %s %s risk=%s", slot->id,
             slot->app, slot->action, a1_risk_names[slot->risk]);
}

/* Answer a parked consent. Shared by the CONSENT verb; fills
 * out (outcome 1/0/-1, or 2 when a God destructive still needs
 * its confirm step). */
static void a1_answer_consent(const char *id, const char *answer,
                              struct a1_outcome *out)
{
    memset(out, 0, sizeof(*out));
    out->risk = -1;
    snprintf(out->id, sizeof(out->id), "%s", id);
    struct a1_pending *p = a1_pending_find(id);
    if (!p) {
        out->outcome = -1;
        snprintf(out->code, sizeof(out->code), "unknown_consent");
        snprintf(out->message, sizeof(out->message),
                 "no pending consent %s", id);
        return;
    }
    out->risk = p->risk;
    if (strcmp(answer, "deny") == 0) {
        out->outcome = 0;
        snprintf(out->code, sizeof(out->code), "consent_denied");
        snprintf(out->message, sizeof(out->message),
                 "you said no");
        a1_record(p, "deny", 0, out->code, out->message, NULL);
        a1_pending_clear(p);
        return;
    }
    if (strcmp(answer, "always") == 0 &&
        p->risk == A1_DESTRUCTIVE) {
        out->outcome = -1;
        snprintf(out->code, sizeof(out->code), "always_refused");
        snprintf(out->message, sizeof(out->message),
                 "destructive actions always ask; there is no "
                 "always-allow");
        return; /* still pending: the user can allow or deny */
    }
    if (strcmp(answer, "confirm") == 0 && p->stage != 1) {
        out->outcome = -1;
        snprintf(out->code, sizeof(out->code), "confirm_refused");
        snprintf(out->message, sizeof(out->message),
                 "confirm only follows allow on a destructive "
                 "action under God Mode");
        return;
    }
    if (strcmp(answer, "allow") == 0 && g_god_mode &&
        p->risk == A1_DESTRUCTIVE && p->stage == 0) {
        /* Two-step confirm under God Mode: allow arms it, a
         * second explicit confirm runs it. */
        p->stage = 1;
        out->outcome = 2;
        snprintf(out->code, sizeof(out->code), "confirm_required");
        snprintf(out->message, sizeof(out->message),
                 "destructive under God Mode: confirm to run");
        log_line("AID A1 CONSENT id=%s armed, awaiting confirm",
                 p->id);
        return;
    }
    if (strcmp(answer, "allow") != 0 &&
        strcmp(answer, "always") != 0 &&
        strcmp(answer, "confirm") != 0) {
        out->outcome = -1;
        snprintf(out->code, sizeof(out->code), "bad_answer");
        snprintf(out->message, sizeof(out->message),
                 "answer must be allow, deny, always, or confirm");
        return;
    }

    /* Re-validate at execution time: the app, action, risk, and
     * signing identity must be what the user was shown, the tier
     * must still be in the grant, and the per-app grant must not
     * have been revoked to never while the card was up. */
    struct a1_app *apps = NULL;
    size_t napps = a1_load_catalog(&apps);
    const struct a1_app *app = a1_find_app(apps, napps, p->app);
    const struct a1_action *act =
        app && !p->is_state ? a1_find_action(app, p->action) : NULL;
    int stale = 0;
    if (!app)
        stale = 1;
    else if (!p->is_state && !act)
        stale = 1;
    else if (act && act->risk > p->risk)
        stale = 1;
    else if ((app->key_id == NULL) != (p->key_id == NULL) ||
             (app->key_id && p->key_id &&
              strcmp(app->key_id, p->key_id) != 0))
        stale = 1;
    char perm[64];
    snprintf(perm, sizeof(perm), "action.invoke.%s",
             a1_risk_names[p->risk]);
    if (!grant_has(perm))
        stale = 1;
    if (!stale) {
        struct a1_grant *grants = NULL;
        size_t ngrants = a1_load_grants(apps, napps, &grants);
        const char *mode = a1_effective_mode(
            grants, ngrants, p->app, p->action, p->risk);
        if (strcmp(mode, "never") == 0)
            stale = 1;
        a1_free_grants(grants, ngrants);
    }
    if (stale) {
        out->outcome = 0;
        snprintf(out->code, sizeof(out->code), "consent_stale");
        snprintf(out->message, sizeof(out->message),
                 "the app or its permissions changed while "
                 "waiting; ask again");
        a1_record(p, "deny", 0, out->code, out->message, NULL);
        a1_free_catalog(apps, napps);
        a1_pending_clear(p);
        return;
    }

    if (strcmp(answer, "always") == 0) {
        /* Persist the always-allow (per app+action), then run. */
        struct a1_grant *grants = NULL;
        size_t ngrants = a1_load_grants(apps, napps, &grants);
        struct a1_grant *grown = realloc(
            grants, (ngrants + 1) * sizeof(struct a1_grant));
        if (grown) {
            grants = grown;
            /* Replace any existing exact entry. */
            size_t w = 0;
            for (size_t i = 0; i < ngrants; i++) {
                if (strcmp(grants[i].app, p->app) == 0 &&
                    strcmp(grants[i].action, p->action) == 0 &&
                    grants[i].tier == p->risk) {
                    free(grants[i].key_id);
                    continue;
                }
                grants[w++] = grants[i];
            }
            ngrants = w;
            struct a1_grant *g = &grants[ngrants++];
            memset(g, 0, sizeof(*g));
            snprintf(g->app, sizeof(g->app), "%s", p->app);
            snprintf(g->action, sizeof(g->action), "%s", p->action);
            snprintf(g->mode, sizeof(g->mode), "always");
            g->tier = p->risk;
            if (p->key_id)
                g->key_id = strdup(p->key_id);
            if (a1_save_grants(grants, ngrants) != 0)
                log_line("AID A1 always-allow for %s %s could "
                         "not be saved",
                         p->app, p->action);
        }
        a1_free_grants(grants, ngrants);
    }
    a1_free_catalog(apps, napps);

    const char *consent_path =
        strcmp(answer, "always") == 0
            ? "always"
            : strcmp(answer, "confirm") == 0 ? "confirm" : "tap";
    /* Execute from a stack copy so the slot frees before the
     * (blocking) route. */
    struct a1_pending local = *p;
    memset(p, 0, sizeof(*p));
    a1_execute(&local, consent_path, out);
    a1_pending_clear(&local);
}

/* Withdraw/expire parked consents: lock withdraws all of them
 * (no consent answers from behind the lock, and nothing runs
 * after unlock that was asked before it); the 120 s timeout is
 * a denial. Called from the main loop and at run_verb entry.
 * The lock query only runs while something is parked. */
static void a1_tick(void)
{
    int any = 0;
    for (int i = 0; i < A1_MAX_PENDING; i++)
        if (g_a1_pending[i].used)
            any = 1;
    if (!any)
        return;
    int locked = lock_is_locked() == 1;
    double now = a1_now_mono();
    for (int i = 0; i < A1_MAX_PENDING; i++) {
        struct a1_pending *p = &g_a1_pending[i];
        if (!p->used)
            continue;
        if (locked) {
            a1_record(p, "locked", 0, "consent_locked",
                      "the device locked while waiting for consent",
                      NULL);
            log_line("AID A1 CONSENT id=%s withdrawn (locked)",
                     p->id);
            a1_pending_clear(p);
        } else if (now >= p->deadline_mono) {
            a1_record(p, "timeout", 0, "consent_timeout",
                      "no answer in time; treated as no", NULL);
            log_line("AID A1 CONSENT id=%s timed out (denied)",
                     p->id);
            a1_pending_clear(p);
        }
    }
}

/* Backend INVOKE/STATE adapter: format the outcome as the
 * OBSERVE line the session loop writes back. */
static int a1_run_action(const struct action *a, char *detail,
                         size_t detail_cap, int via_relay)
{
    struct a1_outcome out;
    if (strcmp(a->verb, "STATE") == 0) {
        a1_invoke_core(a->arg1, "__state", "{}", 1, g_selected,
                       via_relay, &out);
    } else {
        /* rest = "<app> <action> <json...>"; params is whatever
         * follows the action token (may be empty). */
        const char *p = a->rest;
        for (int tok = 0; tok < 2 && *p; tok++) {
            while (*p && *p != ' ' && *p != '\t')
                p++;
            while (*p == ' ' || *p == '\t')
                p++;
        }
        a1_invoke_core(a->arg1, a->arg2, p, 0, g_selected,
                       via_relay, &out);
    }
    const char *risk = out.risk >= 0 ? a1_risk_names[out.risk]
                                     : "unknown";
    if (out.outcome == 1) {
        const char *result = out.result_json ? out.result_json
                                             : "null";
        int n;
        if (strcmp(a->verb, "STATE") == 0)
            n = snprintf(detail, detail_cap,
                         "OBSERVE state app=%s receipt=%s state=%s",
                         a->arg1, out.id, result);
        else
            n = snprintf(detail, detail_cap,
                         "OBSERVE ok app=%s action=%s risk=%s "
                         "receipt=%s result=%s",
                         a->arg1, a->arg2, risk, out.id, result);
        if (n < 0 || (size_t)n >= detail_cap) {
            /* Result too large for the observation line: say so
             * and point at the receipt, which holds it whole. */
            if (strcmp(a->verb, "STATE") == 0)
                snprintf(detail, detail_cap,
                         "OBSERVE state app=%s receipt=%s "
                         "state={\"truncated\":true}",
                         a->arg1, out.id);
            else
                snprintf(detail, detail_cap,
                         "OBSERVE ok app=%s action=%s risk=%s "
                         "receipt=%s result={\"truncated\":true}",
                         a->arg1, a->arg2, risk, out.id);
        }
    } else if (out.outcome == 2) {
        snprintf(detail, detail_cap,
                 "OBSERVE consent_required id=%s app=%s "
                 "action=%s risk=%s",
                 out.id, a->arg1,
                 strcmp(a->verb, "STATE") == 0 ? "__state"
                                               : a->arg2,
                 risk);
    } else {
        /* One line, plain code + message for re-planning. */
        char msg[512];
        snprintf(msg, sizeof(msg), "%s", out.message);
        for (char *p = msg; *p; p++)
            if (*p == '\n' || *p == '\r')
                *p = ' ';
        snprintf(detail, detail_cap,
                 "OBSERVE error code=%s app=%s action=%s risk=%s "
                 "receipt=%s message=%s",
                 out.code, a->arg1,
                 strcmp(a->verb, "STATE") == 0 ? "__state"
                                               : a->arg2,
                 risk, out.id, msg);
    }
    free(out.result_json);
    return out.outcome;
}

/* ------------------------------------------------------------------ */
/* catalog JSON + backend delivery                                     */
/* ------------------------------------------------------------------ */

static void a1_sb_param_schema(struct a1_sb *sb,
                               const struct a1_param *p)
{
    a1_sb_add(sb, "{\"type\":");
    a1_sb_json_str(sb, p->type);
    a1_sb_fmt(sb, ",\"required\":%s", p->required ? "true" : "false");
    if (p->sensitive)
        a1_sb_add(sb, ",\"sensitive\":true");
    if (p->max_length > 0)
        a1_sb_fmt(sb, ",\"maxLength\":%ld", p->max_length);
    if (p->has_min)
        a1_sb_fmt(sb, ",\"min\":%g", p->min);
    if (p->has_max)
        a1_sb_fmt(sb, ",\"max\":%g", p->max);
    if (p->describe) {
        a1_sb_add(sb, ",\"describe\":");
        a1_sb_json_str(sb, p->describe);
    }
    if (p->n_values > 0) {
        a1_sb_add(sb, ",\"values\":[");
        for (size_t i = 0; i < p->n_values; i++) {
            if (i)
                a1_sb_add(sb, ",");
            a1_sb_json_str(sb, p->values[i]);
        }
        a1_sb_add(sb, "]");
    }
    if (p->n_accept > 0) {
        a1_sb_add(sb, ",\"accept\":[");
        for (size_t i = 0; i < p->n_accept; i++) {
            if (i)
                a1_sb_add(sb, ",");
            a1_sb_json_str(sb, p->accept[i]);
        }
        a1_sb_add(sb, "]");
    }
    a1_sb_add(sb, "}");
}

static void a1_sb_action_json(struct a1_sb *sb,
                              const struct a1_app *app,
                              const struct a1_action *act,
                              const char *grant_mode)
{
    a1_sb_add(sb, "{\"app\":");
    a1_sb_json_str(sb, app->id);
    a1_sb_add(sb, ",\"action\":");
    a1_sb_json_str(sb, act->name);
    a1_sb_add(sb, ",\"name\":");
    a1_sb_json_str(sb, act->name);
    a1_sb_add(sb, ",\"description\":");
    a1_sb_json_str(sb, act->description ? act->description : "");
    a1_sb_add(sb, ",\"risk\":");
    a1_sb_json_str(sb, a1_risk_names[act->risk]);
    a1_sb_add(sb, ",\"declaredRisk\":");
    a1_sb_json_str(sb, a1_risk_names[act->declared_risk]);
    a1_sb_fmt(sb, ",\"foreground\":%s",
              act->foreground ? "true" : "false");
    a1_sb_add(sb, ",\"undo\":");
    if (act->undo)
        a1_sb_json_str(sb, act->undo);
    else
        a1_sb_add(sb, "null");
    a1_sb_add(sb, ",\"keyId\":");
    if (app->key_id)
        a1_sb_json_str(sb, app->key_id);
    else
        a1_sb_add(sb, "null");
    if (grant_mode) {
        a1_sb_add(sb, ",\"grant\":");
        a1_sb_json_str(sb, grant_mode);
        a1_sb_add(sb, ",\"mode\":");
        a1_sb_json_str(sb, grant_mode);
    }
    a1_sb_add(sb, ",\"params\":{");
    for (size_t i = 0; i < act->n_params; i++) {
        if (i)
            a1_sb_add(sb, ",");
        a1_sb_json_str(sb, act->params[i].name);
        a1_sb_add(sb, ":");
        a1_sb_param_schema(sb, &act->params[i]);
    }
    a1_sb_add(sb, "}}");
}

/* Memory (opt-in): load for the catalog line and the MEMORY
 * verb. Defined here because the catalog line carries it. */
struct a1_memory {
    int enabled;
    long next;
    char **ids;
    char **texts;
    size_t n;
};

static void a1_free_memory(struct a1_memory *m)
{
    a1_free_strs(m->ids, m->n);
    a1_free_strs(m->texts, m->n);
    memset(m, 0, sizeof(*m));
}

static void a1_load_memory(struct a1_memory *m)
{
    memset(m, 0, sizeof(*m));
    m->next = 1;
    char *text = read_file_cap(g_memory_path, 256 * 1024);
    if (!text)
        return; /* never enabled: off, empty */
    char jerr[128];
    jval_t *root = json_parse(text, jerr, sizeof(jerr));
    free(text);
    if (!root || root->type != J_OBJ) {
        log_line("AID A1 memory file unreadable, memory off");
        json_free(root);
        return;
    }
    m->enabled = json_bool(json_obj_get(root, "enabled"), 0);
    const jval_t *next = json_obj_get(root, "next");
    if (next && next->type == J_NUM && next->number >= 1)
        m->next = (long)next->number;
    const jval_t *entries = json_obj_get(root, "entries");
    if (entries && entries->type == J_ARR) {
        m->ids = calloc(entries->len ? entries->len : 1,
                        sizeof(char *));
        m->texts = calloc(entries->len ? entries->len : 1,
                          sizeof(char *));
        if (m->ids && m->texts) {
            for (size_t i = 0; i < entries->len; i++) {
                const jval_t *e = json_arr_get(entries, i);
                const char *id =
                    e ? json_str(json_obj_get(e, "id")) : NULL;
                const char *txt =
                    e ? json_str(json_obj_get(e, "text")) : NULL;
                if (!id || !txt)
                    continue;
                m->ids[m->n] = strdup(id);
                m->texts[m->n] = strdup(txt);
                if (m->ids[m->n] && m->texts[m->n])
                    m->n++;
            }
        }
    }
    json_free(root);
}

static int a1_save_memory(const struct a1_memory *m)
{
    struct a1_sb sb = { 0 };
    a1_sb_fmt(&sb, "{\"version\":1,\"enabled\":%s,\"next\":%ld,"
                   "\"entries\":[",
              m->enabled ? "true" : "false", m->next);
    for (size_t i = 0; i < m->n; i++) {
        if (i)
            a1_sb_add(&sb, ",");
        a1_sb_add(&sb, "{\"id\":");
        a1_sb_json_str(&sb, m->ids[i]);
        a1_sb_add(&sb, ",\"text\":");
        a1_sb_json_str(&sb, m->texts[i]);
        a1_sb_add(&sb, "}");
    }
    a1_sb_add(&sb, "]}\n");
    char *text = a1_sb_finish(&sb);
    if (!text)
        return -1;
    a1_mkdir_parent(g_memory_path);
    int rc = write_file_atomic(g_memory_path, text);
    free(text);
    return rc;
}

/* The catalog offered to the backend: only actions the grant
 * makes reachable (tier permission present, per-app mode not
 * never), effective risk already floored. NULL when nothing is
 * offerable — the session payload then stays byte-identical to
 * the pre-A1 protocol. */
static char *a1_catalog_history_line(void)
{
    struct a1_app *apps = NULL;
    size_t napps = a1_load_catalog(&apps);
    if (napps == 0) {
        a1_free_catalog(apps, napps);
        return NULL;
    }
    struct a1_grant *grants = NULL;
    size_t ngrants = a1_load_grants(apps, napps, &grants);
    struct a1_sb cat = { 0 };
    a1_sb_add(&cat, "{\"version\":1,\"apps\":[");
    size_t offered_apps = 0;
    for (size_t i = 0; i < napps; i++) {
        struct a1_sb app_sb = { 0 };
        size_t offered = 0;
        for (size_t j = 0; j < apps[i].n_actions; j++) {
            const struct a1_action *act = &apps[i].actions[j];
            char perm[64];
            snprintf(perm, sizeof(perm), "action.invoke.%s",
                     a1_risk_names[act->risk]);
            if (!grant_has(perm))
                continue;
            const char *mode = a1_effective_mode(
                grants, ngrants, apps[i].id, act->name, act->risk);
            if (strcmp(mode, "never") == 0)
                continue;
            if (offered)
                a1_sb_add(&app_sb, ",");
            a1_sb_action_json(&app_sb, &apps[i], act, mode);
            offered++;
        }
        if (offered == 0) {
            free(app_sb.buf);
            continue;
        }
        if (offered_apps)
            a1_sb_add(&cat, ",");
        a1_sb_add(&cat, "{\"id\":");
        a1_sb_json_str(&cat, apps[i].id);
        a1_sb_add(&cat, ",\"description\":");
        a1_sb_json_str(&cat,
                       apps[i].description ? apps[i].description
                                           : "");
        a1_sb_add(&cat, ",\"keyId\":");
        if (apps[i].key_id)
            a1_sb_json_str(&cat, apps[i].key_id);
        else
            a1_sb_add(&cat, "null");
        a1_sb_add(&cat, ",\"actions\":[");
        if (app_sb.buf)
            a1_sb_add(&cat, app_sb.buf);
        free(app_sb.buf);
        a1_sb_add(&cat, "]}");
        offered_apps++;
    }
    a1_sb_add(&cat, "]}");
    a1_free_grants(grants, ngrants);
    a1_free_catalog(apps, napps);
    char *catalog = a1_sb_finish(&cat);
    if (!catalog || offered_apps == 0) {
        free(catalog);
        return NULL;
    }
    if (strlen(catalog) > A1_CATALOG_JSON_CAP) {
        log_line("AID A1 catalog too large for the session "
                 "payload (%zu bytes), not offered; ACTIONS "
                 "still serves it",
                 strlen(catalog));
        free(catalog);
        return NULL;
    }
    /* The line the model reads. The instruction sentence names
     * the verbs; the CATALOG marker keeps the JSON findable for
     * a future native backend. Memory entries (opt-in only)
     * ride as data after it. */
    struct a1_sb text = { 0 };
    a1_sb_add(&text,
              "[system] App action catalog. To call an action, "
              "emit one line: INVOKE <app> <action> "
              "<json-params>. To read an app's state, emit: "
              "STATE <app>. The system enforces consent: "
              "sensitive and destructive actions may answer "
              "OBSERVE consent_required and run only after the "
              "user approves. CATALOG ");
    a1_sb_add(&text, catalog);
    free(catalog);
    struct a1_memory mem;
    a1_load_memory(&mem);
    if (mem.enabled && mem.n > 0) {
        a1_sb_add(&text, " MEMORY [");
        for (size_t i = 0; i < mem.n; i++) {
            if (i)
                a1_sb_add(&text, ",");
            a1_sb_json_str(&text, mem.texts[i]);
        }
        a1_sb_add(&text, "]");
    }
    a1_free_memory(&mem);
    char *plain = a1_sb_finish(&text);
    if (!plain)
        return NULL;
    /* HISTORY wire escaping: \\ -> \\\\, newline -> \\n, tab ->
     * \\t (the backends unescape before the model sees it). */
    struct a1_sb line = { 0 };
    a1_sb_add(&line, "HISTORY user ");
    for (const char *p = plain; *p; p++) {
        if (*p == '\\')
            a1_sb_add(&line, "\\\\");
        else if (*p == '\n')
            a1_sb_add(&line, "\\n");
        else if (*p == '\t')
            a1_sb_add(&line, "\\t");
        else
            a1_sb_addn(&line, p, 1);
    }
    a1_sb_add(&line, "\n");
    free(plain);
    return a1_sb_finish(&line);
}

/* ------------------------------------------------------------------ */
/* control verbs                                                       */
/* ------------------------------------------------------------------ */

static void a1_reply(reply_fn reply, void *ctx, int from_ctl,
                     const char *line)
{
    if (from_ctl) {
        /* The control serial's replies are console log lines,
         * like every other verb's. */
        char buf[2048];
        snprintf(buf, sizeof(buf), "AID %s", line);
        size_t n = strlen(buf);
        while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == '\r'))
            buf[--n] = '\0';
        log_line("%s", buf);
    } else if (reply) {
        reply(ctx, line);
    }
}

static void a1_reply_fmt(reply_fn reply, void *ctx, int from_ctl,
                         const char *fmt, ...)
{
    char buf[8192];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    a1_reply(reply, ctx, from_ctl, buf);
}

/* Split the next space-separated token off *cursor (mutates the
 * buffer). Returns the token or NULL; *cursor ends at the rest. */
static char *a1_next_token(char **cursor)
{
    char *p = *cursor;
    if (!p)
        return NULL;
    while (*p == ' ' || *p == '\t')
        p++;
    if (!*p) {
        *cursor = p;
        return NULL;
    }
    char *start = p;
    while (*p && *p != ' ' && *p != '\t')
        p++;
    if (*p) {
        *p = '\0';
        *cursor = p + 1;
    } else {
        *cursor = p;
    }
    return start;
}

static int a1_is_verb(const char *verb)
{
    static const char *const verbs[] = {
        "ACTIONS", "INVOKE", "STATE", "PENDING", "CONSENT",
        "GRANTS",  "GRANT",  "MEMORY", "RECEIPTS",
    };
    for (size_t i = 0; i < sizeof(verbs) / sizeof(verbs[0]); i++)
        if (strcmp(verb, verbs[i]) == 0)
            return 1;
    return 0;
}

/* Run one A1 control verb. Returns 1 when handled. The lock gate
 * in run_verb has already refused every verb while locked, and
 * a1_tick has withdrawn parked consents. */
static int a1_run_verb(const char *verb, char *arg, reply_fn reply,
                       void *ctx, int from_ctl)
{
    if (!a1_is_verb(verb))
        return 0;

    if (strcmp(verb, "ACTIONS") == 0) {
        struct a1_app *apps = NULL;
        size_t napps = a1_load_catalog(&apps);
        struct a1_grant *grants = NULL;
        size_t ngrants = a1_load_grants(apps, napps, &grants);
        const char *filter = arg;
        if (filter && !a1_find_app(apps, napps, filter)) {
            a1_reply_fmt(reply, ctx, from_ctl,
                         "ERR unknown app %s\n", filter);
            a1_free_grants(grants, ngrants);
            a1_free_catalog(apps, napps);
            return 1;
        }
        size_t count = 0, app_count = 0;
        for (size_t i = 0; i < napps; i++) {
            if (filter && strcmp(apps[i].id, filter) != 0)
                continue;
            app_count++;
            for (size_t j = 0; j < apps[i].n_actions; j++) {
                const struct a1_action *act = &apps[i].actions[j];
                const char *mode = a1_effective_mode(
                    grants, ngrants, apps[i].id, act->name,
                    act->risk);
                struct a1_sb sb = { 0 };
                a1_sb_add(&sb, "ACTION ");
                a1_sb_action_json(&sb, &apps[i], act, mode);
                a1_sb_add(&sb, "\n");
                char *line = a1_sb_finish(&sb);
                if (line) {
                    a1_reply(reply, ctx, from_ctl, line);
                    free(line);
                    count++;
                }
            }
        }
        a1_reply_fmt(reply, ctx, from_ctl,
                     "OK actions=%zu apps=%zu\n", count, app_count);
        a1_free_grants(grants, ngrants);
        a1_free_catalog(apps, napps);
        return 1;
    }

    if (strcmp(verb, "INVOKE") == 0 || strcmp(verb, "STATE") == 0) {
        int is_state = strcmp(verb, "STATE") == 0;
        char *cursor = arg;
        char *app_id = a1_next_token(&cursor);
        char *action = is_state ? (char *)"__state"
                                : a1_next_token(&cursor);
        if (!app_id || !action) {
            a1_reply_fmt(reply, ctx, from_ctl,
                         "ERR usage: %s\n",
                         is_state ? "STATE <app>"
                                  : "INVOKE <app> <action> <json>");
            return 1;
        }
        while (cursor && (*cursor == ' ' || *cursor == '\t'))
            cursor++;
        struct a1_outcome out;
        a1_invoke_core(app_id, action, is_state ? "{}" : cursor,
                       is_state, "control", 0, &out);
        const char *risk = out.risk >= 0
                               ? a1_risk_names[out.risk]
                               : "unknown";
        if (out.outcome == 1) {
            if (is_state)
                a1_reply_fmt(reply, ctx, from_ctl,
                             "OK state app=%s receipt=%s "
                             "state=%s\n",
                             app_id, out.id,
                             out.result_json ? out.result_json
                                             : "null");
            else
                a1_reply_fmt(reply, ctx, from_ctl,
                             "OK invoke app=%s action=%s risk=%s "
                             "receipt=%s result=%s\n",
                             app_id, action, risk, out.id,
                             out.result_json ? out.result_json
                                             : "null");
        } else if (out.outcome == 2) {
            a1_reply_fmt(reply, ctx, from_ctl,
                         "ERR consent_required id=%s app=%s "
                         "action=%s risk=%s\n",
                         out.id, app_id, action, risk);
        } else {
            a1_reply_fmt(reply, ctx, from_ctl, "ERR %s %s\n",
                         out.code, out.message);
        }
        free(out.result_json);
        return 1;
    }

    if (strcmp(verb, "PENDING") == 0) {
        double now = a1_now_mono();
        size_t count = 0;
        for (int i = 0; i < A1_MAX_PENDING; i++) {
            struct a1_pending *p = &g_a1_pending[i];
            if (!p->used)
                continue;
            struct a1_sb sb = { 0 };
            a1_sb_add(&sb, "PENDING {\"id\":");
            a1_sb_json_str(&sb, p->id);
            a1_sb_add(&sb, ",\"app\":");
            a1_sb_json_str(&sb, p->app);
            a1_sb_add(&sb, ",\"action\":");
            a1_sb_json_str(&sb, p->action);
            a1_sb_add(&sb, ",\"description\":");
            a1_sb_json_str(&sb,
                           p->description ? p->description : "");
            a1_sb_add(&sb, ",\"summary\":");
            a1_sb_json_str(&sb,
                           p->description ? p->description : "");
            a1_sb_add(&sb, ",\"risk\":");
            a1_sb_json_str(&sb, a1_risk_names[p->risk]);
            a1_sb_add(&sb, ",\"params\":");
            a1_sb_add(&sb,
                      p->params_consent ? p->params_consent : "{}");
            a1_sb_add(&sb, ",\"undo\":");
            if (p->undo)
                a1_sb_json_str(&sb, p->undo);
            else
                a1_sb_add(&sb, "null");
            a1_sb_fmt(&sb, ",\"god\":%s",
                      g_god_mode ? "true" : "false");
            a1_sb_add(&sb, ",\"stage\":");
            a1_sb_json_str(&sb, p->stage == 1
                                    ? "awaiting_confirm"
                                    : "awaiting");
            long expires = (long)(p->deadline_mono - now);
            if (expires < 0)
                expires = 0;
            a1_sb_fmt(&sb, ",\"expiresInSec\":%ld}", expires);
            a1_sb_add(&sb, "\n");
            char *line = a1_sb_finish(&sb);
            if (line) {
                a1_reply(reply, ctx, from_ctl, line);
                free(line);
                count++;
            }
        }
        a1_reply_fmt(reply, ctx, from_ctl, "OK pending=%zu\n",
                     count);
        return 1;
    }

    if (strcmp(verb, "CONSENT") == 0) {
        char *cursor = arg;
        char *id = a1_next_token(&cursor);
        char *answer = a1_next_token(&cursor);
        if (!id || !answer) {
            a1_reply(reply, ctx, from_ctl,
                     "ERR usage: CONSENT <id> "
                     "allow|deny|always|confirm\n");
            return 1;
        }
        struct a1_outcome out;
        a1_answer_consent(id, answer, &out);
        if (out.outcome == 1)
            a1_reply_fmt(reply, ctx, from_ctl,
                         "OK consent id=%s result=%s\n", out.id,
                         out.result_json ? out.result_json
                                         : "null");
        else if (out.outcome == 2)
            a1_reply_fmt(reply, ctx, from_ctl,
                         "OK consent confirm_required id=%s\n",
                         out.id);
        else if (out.outcome == 0)
            a1_reply_fmt(reply, ctx, from_ctl,
                         "OK consent denied id=%s code=%s\n",
                         out.id, out.code);
        else
            a1_reply_fmt(reply, ctx, from_ctl, "ERR %s %s\n",
                         out.code, out.message);
        free(out.result_json);
        return 1;
    }

    if (strcmp(verb, "GRANTS") == 0) {
        struct a1_app *apps = NULL;
        size_t napps = a1_load_catalog(&apps);
        struct a1_grant *grants = NULL;
        size_t ngrants = a1_load_grants(apps, napps, &grants);
        for (size_t i = 0; i < ngrants; i++) {
            struct a1_sb sb = { 0 };
            a1_sb_add(&sb, "GRANT {\"app\":");
            a1_sb_json_str(&sb, grants[i].app);
            a1_sb_add(&sb, ",\"action\":");
            a1_sb_json_str(&sb, grants[i].action);
            a1_sb_add(&sb, ",\"tier\":");
            a1_sb_json_str(&sb, a1_risk_names[grants[i].tier]);
            a1_sb_add(&sb, ",\"mode\":");
            a1_sb_json_str(&sb, grants[i].mode);
            a1_sb_add(&sb, ",\"keyId\":");
            if (grants[i].key_id)
                a1_sb_json_str(&sb, grants[i].key_id);
            else
                a1_sb_add(&sb, "null");
            a1_sb_add(&sb, "}\n");
            char *line = a1_sb_finish(&sb);
            if (line) {
                a1_reply(reply, ctx, from_ctl, line);
                free(line);
            }
        }
        a1_reply_fmt(reply, ctx, from_ctl,
                     "OK grants=%zu defaults=routine:on,"
                     "sensitive:ask,destructive:ask\n",
                     ngrants);
        a1_free_grants(grants, ngrants);
        a1_free_catalog(apps, napps);
        return 1;
    }

    if (strcmp(verb, "GRANT") == 0) {
        /* GRANT <app> <tier|action> <mode>: mode is
         * on|always|ask|never, or off|revoke to remove the
         * stored decision (back to the default). */
        char *cursor = arg;
        char *app_id = a1_next_token(&cursor);
        char *what = a1_next_token(&cursor);
        char *mode = a1_next_token(&cursor);
        if (!app_id || !what || !mode) {
            a1_reply(reply, ctx, from_ctl,
                     "ERR usage: GRANT <app> <tier|action> "
                     "<on|always|ask|never|off>\n");
            return 1;
        }
        struct a1_app *apps = NULL;
        size_t napps = a1_load_catalog(&apps);
        const struct a1_app *app = a1_find_app(apps, napps, app_id);
        if (!app) {
            a1_reply_fmt(reply, ctx, from_ctl,
                         "ERR unknown app %s\n", app_id);
            a1_free_catalog(apps, napps);
            return 1;
        }
        int tier = a1_risk_parse(what);
        const char *action = "*";
        if (tier < 0) {
            const struct a1_action *act =
                a1_find_action(app, what);
            if (!act) {
                a1_reply_fmt(reply, ctx, from_ctl,
                             "ERR unknown tier or action %s\n",
                             what);
                a1_free_catalog(apps, napps);
                return 1;
            }
            tier = act->risk;
            action = what;
        }
        int revoke = strcmp(mode, "off") == 0 ||
                     strcmp(mode, "revoke") == 0;
        const char *stored_mode = mode;
        if (!revoke) {
            if (strcmp(mode, "on") == 0 && tier == A1_SENSITIVE)
                stored_mode = "always";
            if (!a1_mode_valid(tier, stored_mode)) {
                a1_reply_fmt(reply, ctx, from_ctl,
                             "ERR mode %s is not allowed for "
                             "%s actions\n",
                             mode, a1_risk_names[tier]);
                a1_free_catalog(apps, napps);
                return 1;
            }
        }
        if (audit_probe() != 0) {
            a1_reply(reply, ctx, from_ctl,
                     "ERR audit_unavailable audit log "
                     "unavailable\n");
            a1_free_catalog(apps, napps);
            return 1;
        }
        struct a1_grant *grants = NULL;
        size_t ngrants = a1_load_grants(apps, napps, &grants);
        struct a1_grant *grown = realloc(
            grants, (ngrants + 1) * sizeof(struct a1_grant));
        if (!grown && !revoke) {
            a1_reply(reply, ctx, from_ctl,
                     "ERR out_of_memory out of memory\n");
            a1_free_grants(grants, ngrants);
            a1_free_catalog(apps, napps);
            return 1;
        }
        if (grown)
            grants = grown;
        size_t w = 0;
        int existed = 0;
        for (size_t i = 0; i < ngrants; i++) {
            if (strcmp(grants[i].app, app_id) == 0 &&
                strcmp(grants[i].action, action) == 0 &&
                grants[i].tier == tier) {
                free(grants[i].key_id);
                existed = 1;
                continue;
            }
            grants[w++] = grants[i];
        }
        ngrants = w;
        if (!revoke) {
            struct a1_grant *g = &grants[ngrants++];
            memset(g, 0, sizeof(*g));
            snprintf(g->app, sizeof(g->app), "%s", app_id);
            snprintf(g->action, sizeof(g->action), "%s", action);
            snprintf(g->mode, sizeof(g->mode), "%s", stored_mode);
            g->tier = tier;
            if (app->key_id)
                g->key_id = strdup(app->key_id);
        }
        int saved = a1_save_grants(grants, ngrants) == 0;
        char audit_line[512];
        snprintf(audit_line, sizeof(audit_line),
                 "GRANT %s %s tier=%s mode=%s", app_id, action,
                 a1_risk_names[tier], revoke ? "off" : stored_mode);
        audit_append("control", audit_line, saved ? "OK" : "FAILED",
                     "", 0);
        if (saved)
            a1_reply_fmt(reply, ctx, from_ctl,
                         "OK grant app=%s action=%s tier=%s "
                         "mode=%s existed=%d\n",
                         app_id, action, a1_risk_names[tier],
                         revoke ? "off" : stored_mode, existed);
        else
            a1_reply(reply, ctx, from_ctl,
                     "ERR grant_save_failed could not save the "
                     "grant\n");
        a1_free_grants(grants, ngrants);
        a1_free_catalog(apps, napps);
        return 1;
    }

    if (strcmp(verb, "MEMORY") == 0) {
        char *cursor = arg;
        char *sub = a1_next_token(&cursor);
        if (!sub) {
            a1_reply(reply, ctx, from_ctl,
                     "ERR usage: MEMORY "
                     "enable|disable|list|add <text>|delete <id>\n");
            return 1;
        }
        struct a1_memory mem;
        a1_load_memory(&mem);
        if (strcmp(sub, "list") == 0) {
            for (size_t i = 0; i < mem.n; i++) {
                struct a1_sb sb = { 0 };
                a1_sb_add(&sb, "MEMORY {\"id\":");
                a1_sb_json_str(&sb, mem.ids[i]);
                a1_sb_add(&sb, ",\"text\":");
                a1_sb_json_str(&sb, mem.texts[i]);
                a1_sb_add(&sb, "}\n");
                char *line = a1_sb_finish(&sb);
                if (line) {
                    a1_reply(reply, ctx, from_ctl, line);
                    free(line);
                }
            }
            a1_reply_fmt(reply, ctx, from_ctl,
                         "OK memory=%s count=%zu\n",
                         mem.enabled ? "on" : "off", mem.n);
            a1_free_memory(&mem);
            return 1;
        }
        if (audit_probe() != 0) {
            a1_reply(reply, ctx, from_ctl,
                     "ERR audit_unavailable audit log "
                     "unavailable\n");
            a1_free_memory(&mem);
            return 1;
        }
        if (strcmp(sub, "enable") == 0 ||
            strcmp(sub, "disable") == 0) {
            mem.enabled = strcmp(sub, "enable") == 0;
            int saved = a1_save_memory(&mem) == 0;
            audit_append("control",
                         mem.enabled ? "MEMORY enable"
                                     : "MEMORY disable",
                         saved ? "OK" : "FAILED", "", 0);
            if (saved)
                a1_reply_fmt(reply, ctx, from_ctl,
                             "OK memory=%s count=%zu\n",
                             mem.enabled ? "on" : "off", mem.n);
            else
                a1_reply(reply, ctx, from_ctl,
                             "ERR memory_save_failed could not "
                             "save memory\n");
            a1_free_memory(&mem);
            return 1;
        }
        if (strcmp(sub, "add") == 0) {
            while (cursor && (*cursor == ' ' || *cursor == '\t'))
                cursor++;
            if (!mem.enabled) {
                a1_reply(reply, ctx, from_ctl,
                         "ERR memory_off memory is off; enable "
                         "it first (opt-in)\n");
                a1_free_memory(&mem);
                return 1;
            }
            if (!cursor || !*cursor || strlen(cursor) > 500) {
                a1_reply(reply, ctx, from_ctl,
                         "ERR usage: MEMORY add <text> (max 500 "
                         "chars)\n");
                a1_free_memory(&mem);
                return 1;
            }
            if (mem.n >= 200) {
                a1_reply(reply, ctx, from_ctl,
                         "ERR memory_full memory holds 200 "
                         "entries; delete some first\n");
                a1_free_memory(&mem);
                return 1;
            }
            char id[32];
            snprintf(id, sizeof(id), "mem-%ld", mem.next++);
            char **nids = realloc(mem.ids,
                                  (mem.n + 1) * sizeof(char *));
            char **ntexts = realloc(mem.texts,
                                    (mem.n + 1) * sizeof(char *));
            if (!nids || !ntexts) {
                a1_reply(reply, ctx, from_ctl,
                         "ERR out_of_memory out of memory\n");
                a1_free_memory(&mem);
                return 1;
            }
            mem.ids = nids;
            mem.texts = ntexts;
            mem.ids[mem.n] = strdup(id);
            mem.texts[mem.n] = strdup(cursor);
            mem.n++;
            int saved = a1_save_memory(&mem) == 0;
            /* The text itself stays out of the audit log. */
            audit_append("control", "MEMORY add",
                         saved ? "OK" : "FAILED", id, 0);
            if (saved)
                a1_reply_fmt(reply, ctx, from_ctl,
                             "OK memory added id=%s count=%zu\n",
                             id, mem.n);
            else
                a1_reply(reply, ctx, from_ctl,
                             "ERR memory_save_failed could not "
                             "save memory\n");
            a1_free_memory(&mem);
            return 1;
        }
        if (strcmp(sub, "delete") == 0) {
            char *id = a1_next_token(&cursor);
            if (!id) {
                a1_reply(reply, ctx, from_ctl,
                         "ERR usage: MEMORY delete <id>\n");
                a1_free_memory(&mem);
                return 1;
            }
            size_t w = 0;
            int existed = 0;
            for (size_t i = 0; i < mem.n; i++) {
                if (strcmp(mem.ids[i], id) == 0) {
                    free(mem.ids[i]);
                    free(mem.texts[i]);
                    existed = 1;
                    continue;
                }
                mem.ids[w] = mem.ids[i];
                mem.texts[w] = mem.texts[i];
                w++;
            }
            mem.n = w;
            if (!existed) {
                a1_reply_fmt(reply, ctx, from_ctl,
                             "ERR unknown memory id %s\n", id);
                a1_free_memory(&mem);
                return 1;
            }
            int saved = a1_save_memory(&mem) == 0;
            audit_append("control", "MEMORY delete",
                         saved ? "OK" : "FAILED", id, 0);
            if (saved)
                a1_reply_fmt(reply, ctx, from_ctl,
                             "OK memory deleted id=%s count=%zu\n",
                             id, mem.n);
            else
                a1_reply(reply, ctx, from_ctl,
                             "ERR memory_save_failed could not "
                             "save memory\n");
            a1_free_memory(&mem);
            return 1;
        }
        a1_reply(reply, ctx, from_ctl,
                 "ERR usage: MEMORY "
                 "enable|disable|list|add <text>|delete <id>\n");
        a1_free_memory(&mem);
        return 1;
    }

    if (strcmp(verb, "RECEIPTS") == 0) {
        long want = 20;
        if (arg && *arg) {
            char *end = NULL;
            long v = strtol(arg, &end, 10);
            if (end != arg && v > 0)
                want = v > 200 ? 200 : v;
        }
        char *text = read_file_cap(g_receipts_path, 4 * 1024 * 1024);
        size_t count = 0;
        if (text) {
            /* Collect line starts, emit the last `want`. */
            size_t cap = 256, nlines = 0;
            char **lines = malloc(cap * sizeof(char *));
            if (lines) {
                char *save = NULL;
                for (char *tok = strtok_r(text, "\n", &save); tok;
                     tok = strtok_r(NULL, "\n", &save)) {
                    if (!*tok)
                        continue;
                    if (nlines == cap) {
                        cap *= 2;
                        char **nl = realloc(lines,
                                            cap * sizeof(char *));
                        if (!nl)
                            break;
                        lines = nl;
                    }
                    lines[nlines++] = tok;
                }
                size_t start = nlines > (size_t)want
                                   ? nlines - (size_t)want
                                   : 0;
                for (size_t i = start; i < nlines; i++) {
                    struct a1_sb sb = { 0 };
                    a1_sb_add(&sb, "RECEIPT ");
                    a1_sb_add(&sb, lines[i]);
                    a1_sb_add(&sb, "\n");
                    char *line = a1_sb_finish(&sb);
                    if (line) {
                        a1_reply(reply, ctx, from_ctl, line);
                        free(line);
                        count++;
                    }
                }
                free(lines);
            }
            free(text);
        }
        a1_reply_fmt(reply, ctx, from_ctl, "OK receipts=%zu\n",
                     count);
        return 1;
    }

    return 0;
}

/* P9b: forward one backend PART line to the CHAT client. The ctx is
 * the client's reply pair (reply fn + its ctx); the line is written
 * verbatim with its newline, so the CLI prints it the moment it
 * arrives. A dead peer fails silently inside reply — the turn still
 * completes, and the final OK line carries the whole TEXT. P9d: a
 * PROGRESS line rides the same forwarder, verbatim, for the same
 * reason. */
struct part_fwd_ctx {
    reply_fn reply;
    void *ctx;
};

static void forward_part_line(void *p, const char *line)
{
    struct part_fwd_ctx *fwd = p;
    char out[TEXT_CAP + 32];
    size_t n = strlen(line);
    if (n >= sizeof(out) - 1)
        return; /* cannot happen: the read buffer bounds it */
    memcpy(out, line, n);
    out[n++] = '\n';
    out[n] = '\0';
    fwd->reply(fwd->ctx, out);
}

static void run_verb(const char *verb_line, reply_fn reply, void *ctx,
                     int from_ctl, int via_relay)
{
    /* TASK_CAP: the verb line may carry a 16 KiB ASK task. Replies
     * stay short (out is LINE_CAP). */
    char line[TASK_CAP];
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
    /* A1: expire/withdraw parked consents first — a lock
     * withdraws them even though the verb below is about to be
     * refused by the lock gate, and a timeout is a denial even
     * if nobody polls PENDING. */
    a1_tick();
    /* Lock gate (P5): while the device is locked, every verb
     * refuses with a plain "device locked" — never a generic
     * error, so the caller can tell a lock from a crash (a crash
     * answers nothing at all). There is no exempt verb here: the
     * `lock status` / `unlock` exceptions live in `sevyn lock`,
     * not in this daemon, and the AI cannot unlock the device.
     * The control serial takes the same gate (same run_verb). */
    if (lock_is_locked() == 1) {
        log_line("AID LOCKED %s refused: device locked", line);
        if (from_ctl)
            log_line("AID %s FAIL device locked", line);
        else if (reply)
            reply(ctx, "ERR device locked\n");
        return;
    }
    char out[LINE_CAP];
    char backends[4096];
    char grant[4096];
    backends_csv(backends, sizeof(backends));
    grant_csv(grant, sizeof(grant));

    /* A1 typed-action verbs (ACTIONS/INVOKE/STATE/PENDING/
     * CONSENT/GRANTS/GRANT/MEMORY/RECEIPTS). */
    if (a1_run_verb(line, arg, reply, ctx, from_ctl))
        return;

    if (strcmp(line, "PING") == 0) {
        if (from_ctl)
            log_line("AID PONG");
        else if (reply)
            reply(ctx, "OK pong\n");
        return;
    }
    if (strcmp(line, "LIST") == 0) {
        scan_backends();
        backends_csv(backends, sizeof(backends));
        if (from_ctl)
            log_line("AID LIST selected=%s backends=%s", g_selected,
                     backends);
        else if (reply) {
            snprintf(out, sizeof(out), "OK selected=%s backends=%s\n",
                     g_selected, backends);
            reply(ctx, out);
        }
        return;
    }
    if (strcmp(line, "SELECT") == 0) {
        if (!arg) {
            if (from_ctl)
                log_line("AID SELECT FAIL usage");
            else if (reply)
                reply(ctx, "ERR usage: SELECT <id>\n");
            return;
        }
        scan_backends();
        if (backend_index(arg) < 0) {
            if (from_ctl)
                log_line("AID SELECT FAIL unknown backend %s", arg);
            else if (reply) {
                snprintf(out, sizeof(out),
                         "ERR unknown backend %s\n", arg);
                reply(ctx, out);
            }
            return;
        }
        snprintf(g_selected, sizeof(g_selected), "%s", arg);
        if (save_selection() != 0)
            log_line("AID SELECT %s (selection NOT persisted)", arg);
        if (from_ctl)
            log_line("AID SELECT OK %s", arg);
        else if (reply) {
            snprintf(out, sizeof(out), "OK selected %s\n", arg);
            reply(ctx, out);
        }
        return;
    }
    if (strcmp(line, "STATUS") == 0) {
        scan_backends();
        backends_csv(backends, sizeof(backends));
        /* Phase 2 relay: STATUS gains relay=<on|off|idle> — the
         * daemon's own view of the relay state (what the tray reads
         * via statusd). Additive, after god_mode. Phase 3 (B1):
         * chats=<n> counts the open conversations, after relay. */
        int n_chats = 0;
        for (int i = 0; i < MAX_CHATS; i++)
            if (g_chats[i].in_use)
                n_chats++;
        if (from_ctl)
            log_line("AID STATUS selected=%s backends=%s grant=%s "
                     "god_mode=%s relay=%s chats=%d",
                     g_selected, backends, grant,
                     g_god_mode ? "on" : "off", g_relay, n_chats);
        else if (reply) {
            snprintf(out, sizeof(out),
                     "OK selected=%s backends=%s grant=%s god_mode=%s "
                     "relay=%s chats=%d\n",
                     g_selected, backends, grant,
                     g_god_mode ? "on" : "off", g_relay, n_chats);
            reply(ctx, out);
        }
        return;
    }
    /* RELOAD (P0): re-read the grant file so god mode can switch on
     * and off without a daemon restart. A failed reload keeps the
     * old grant — reload never fails open. */
    if (strcmp(line, "RELOAD") == 0) {
        if (reload_grant() == 0) {
            grant_csv(grant, sizeof(grant));
            if (from_ctl)
                log_line("AID RELOAD OK grant=%s", grant);
            else if (reply) {
                snprintf(out, sizeof(out),
                         "OK grant reloaded grant=%s\n", grant);
                reply(ctx, out);
            }
        } else {
            if (from_ctl)
                log_line("AID RELOAD FAIL keeping old grant");
            else if (reply)
                reply(ctx,
                      "ERR grant reload failed, keeping old grant\n");
        }
        return;
    }
    if (strcmp(line, "ASK") == 0) {
        if (!arg) {
            if (from_ctl)
                log_line("AID ASK FAIL usage");
            else if (reply)
                reply(ctx, "ERR usage: ASK <task>\n");
            return;
        }
        scan_backends();
        int bi = backend_index(g_selected);
        if (bi < 0) {
            if (from_ctl)
                log_line("AID ASK FAIL no backend selected");
            else if (reply)
                reply(ctx, "ERR no backend selected\n");
            return;
        }
        char backend_path[4096];
        snprintf(backend_path, sizeof(backend_path), "%s/%s",
                 g_backends_dir, g_backends[bi]);
        /* Per-backend limits (P0): a model backend gets 300 s / 64
         * actions from its .limits file; every other backend keeps
         * 5 s / 32. */
        int timeout_s = BACKEND_TIMEOUT_S;
        size_t max_actions = MAX_ACTIONS;
        read_backend_limits(g_selected, &timeout_s, &max_actions);
        struct action *actions =
            calloc(max_actions, sizeof(struct action));
        if (!actions) {
            if (from_ctl)
                log_line("AID ASK FAIL out of memory");
            else if (reply)
                reply(ctx, "ERR out of memory\n");
            return;
        }
        size_t n_actions = 0;
        char err[256];
        char backend_err[BACKEND_ERR_CAP];
        if (run_backend(backend_path, arg, timeout_s, max_actions,
                        actions, &n_actions, err, sizeof(err),
                        backend_err, sizeof(backend_err)) != 0) {
            free(actions);
            if (from_ctl)
                log_line("AID ASK FAIL backend %s: %s", g_selected,
                         err);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR backend %s failed: %s\n",
                         g_selected, err);
                reply(ctx, out);
            }
            return;
        }
        int allowed = 0, denied = 0, failed = 0;
        int locked = 0;
        for (size_t i = 0; i < n_actions; i++) {
            char detail[8192];
            int rc = run_one_action(&actions[i], detail,
                                    sizeof(detail), via_relay);
            if (rc == -3) {
                /* Lock abort (P5): the device locked mid-ASK —
                 * stop here; nothing further runs, nothing is
                 * queued for after unlock. */
                locked = 1;
                break;
            }
            if (rc == 1)
                allowed++;
            else if (rc == 0 || rc == 2)
                denied++; /* 2 = A1 consent_required, parked */
            else
                failed++;
        }
        free(actions);
        if (locked) {
            log_line("AID ASK FAIL device locked");
            if (!from_ctl && reply)
                reply(ctx, "ERR device locked\n");
            return;
        }
        log_line("AID ASK backend=%s task=\"%s\" allowed=%d denied=%d "
                 "failed=%d",
                 g_selected, arg, allowed, denied, failed);
        if (from_ctl)
            log_line("AID ASK OK backend=%s allowed=%d denied=%d "
                     "failed=%d%s%s",
                     g_selected, allowed, denied, failed,
                     backend_err[0] ? " error=" : "", backend_err);
        else if (reply) {
            snprintf(out, sizeof(out),
                     "OK backend=%s allowed=%d denied=%d failed=%d%s%s\n",
                     g_selected, allowed, denied, failed,
                     backend_err[0] ? " error=" : "", backend_err);
            reply(ctx, out);
        }
        return;
    }
    /* SESSION (P1, §1.4.1, phase 2): an interactive agent loop —
     * the backend proposes one action, the daemon runs it and
     * reports the result, the backend re-plans (read -> fix ->
     * re-check). Same per-backend limits as ASK (D8: the timeout
     * becomes a per-action budget, not a whole-run deadline), same
     * grant checks at every step (run_one_action). Works on the
     * control serial too. */
    if (strcmp(line, "SESSION") == 0) {
        if (!arg) {
            if (from_ctl)
                log_line("AID SESSION FAIL usage");
            else if (reply)
                reply(ctx, "ERR usage: SESSION <task>\n");
            return;
        }
        scan_backends();
        int bi = backend_index(g_selected);
        if (bi < 0) {
            if (from_ctl)
                log_line("AID SESSION FAIL no backend selected");
            else if (reply)
                reply(ctx, "ERR no backend selected\n");
            return;
        }
        char backend_path[4096];
        snprintf(backend_path, sizeof(backend_path), "%s/%s",
                 g_backends_dir, g_backends[bi]);
        int timeout_s = BACKEND_TIMEOUT_S;
        size_t max_actions = MAX_ACTIONS;
        read_backend_limits(g_selected, &timeout_s, &max_actions);
        int allowed = 0, denied = 0, failed = 0;
        char err[256];
        char backend_err[BACKEND_ERR_CAP];
        /* Phase 2 relay (design §5.2): a SESSION from the relay
         * agent is a live remote session — ai.relay goes "on" for
         * the run and back to "idle" when it ends (success or
         * failure; the steady state after a session is idle). The
         * control-serial path passes via_relay 0, so it never
         * touches the key. */
        if (via_relay)
            relay_set_state("on");
        int ssrc = run_session(backend_path, arg, timeout_s, max_actions,
                               &allowed, &denied, &failed, err,
                               sizeof(err), via_relay,
                               backend_err, sizeof(backend_err),
                               NULL, 0, NULL,
                               NULL); /* SESSION takes no TEXT: the
                                         prose answer is the CHAT
                                         turn's, not a session's — and
                                         it takes no PARTs either: the
                                         relay and the CLI both read
                                         one reply line. */
        if (via_relay)
            relay_set_state("idle");
        if (ssrc == -2) {
            /* Lock abort (P5): the device locked mid-session —
             * a plain lock error, not a backend failure, so the
             * caller can tell a lock from a crash. */
            log_line("AID SESSION FAIL device locked");
            if (!from_ctl && reply)
                reply(ctx, "ERR device locked\n");
            return;
        }
        if (ssrc != 0) {
            if (from_ctl)
                log_line("AID SESSION FAIL backend %s: %s", g_selected,
                         err);
            else if (reply) {
                snprintf(out, sizeof(out),
                         "ERR backend %s failed: %s\n", g_selected,
                         err);
                reply(ctx, out);
            }
            return;
        }
        /* Phase 2 relay (design §4.4): the SESSION console line
         * gains the same conditional field as the audit line, so
         * the harness and the console show which sessions came
         * over the relay. */
        log_line("AID SESSION backend=%s%s task=\"%s\" allowed=%d "
                 "denied=%d failed=%d",
                 g_selected, via_relay ? " via=relay" : "", arg,
                 allowed, denied, failed);
        if (from_ctl)
            log_line("AID SESSION OK backend=%s allowed=%d denied=%d "
                     "failed=%d%s%s",
                     g_selected, allowed, denied, failed,
                     backend_err[0] ? " error=" : "", backend_err);
        else if (reply) {
            snprintf(out, sizeof(out),
                     "OK backend=%s allowed=%d denied=%d failed=%d%s%s\n",
                     g_selected, allowed, denied, failed,
                     backend_err[0] ? " error=" : "", backend_err);
            reply(ctx, out);
        }
        return;
    }
    /* CHAT (phase 3, B1; P9c history): a daemon-held conversation.
     * CHAT NEW opens one (the daemon returns its id); CHAT <id>
     * <message> runs one turn (the daemon passes the stored history
     * to the backend and stores the turn's TEXT as the assistant's
     * reply); CHAT END <id> closes it — freeing the in-memory slot
     * but keeping the persisted file, so the conversation survives
     * for reopening. CHAT LIST lists the persisted conversations
     * (one `CHAT <id> <turns> <title>` line each, newest first,
     * then `OK chats=<n>`); CHAT OPEN <id> loads one back into
     * memory and returns its turns as `HISTORY user|assistant`
     * lines, newest first within a 48 KiB budget, then
     * `OK chat=<id> turns=<total> shown=<sent>`. History persists
     * on disk (one file per conversation under the chats dir) and
     * is saved at the end of every turn, so a daemon restart or a
     * reboot does not lose it. Same per-backend limits as
     * ASK/SESSION (D8: the timeout is a per-action budget), same
     * grant checks at every step (run_one_action, via run_session).
     * Works on the control serial too (LIST / OPEN log a summary
     * there; the turns have no reply channel). P9b: a turn streams
     * — the backend's PART lines are forwarded to the socket client
     * as they arrive, and the final OK line still carries the whole
     * TEXT. */
    if (strcmp(line, "CHAT") == 0) {
        if (!arg) {
            if (from_ctl)
                log_line("AID CHAT FAIL usage");
            else if (reply)
                reply(ctx,
                      "ERR usage: CHAT NEW | CHAT <id> <message> | "
                      "CHAT END <id> | CHAT LIST | CHAT OPEN <id>\n");
            return;
        }
        if (strcmp(arg, "NEW") == 0) {
            struct chat *c = chat_new();
            if (!c) {
                if (from_ctl)
                    log_line("AID CHAT FAIL no free chat slots");
                else if (reply)
                    reply(ctx, "ERR no free chat slots\n");
                return;
            }
            /* P9c: the disk holds at most MAX_CHATS
             * conversations — opening a new one evicts the oldest
             * closed file first. */
            chats_evict_to_cap();
            log_line("AID CHAT NEW chat=%s", c->id);
            if (from_ctl)
                log_line("AID CHAT NEW OK chat=%s", c->id);
            else if (reply) {
                snprintf(out, sizeof(out), "OK chat=%s\n", c->id);
                reply(ctx, out);
            }
            return;
        }
        if (strcmp(arg, "LIST") == 0) {
            /* P9c: the persisted conversations, newest first.
             * The title is the first user message (truncated,
             * re-escaped to one line); a conversation with no
             * turns has no file and is not listed. */
            char ids[64][32];
            int n = chats_scan(ids, 64);
            int listed = 0;
            for (int i = n - 1; i >= 0; i--) {
                int turns = 0;
                char title[CHAT_TITLE_LEN + 1];
                char esc_title[2 * CHAT_TITLE_LEN + 1];
                if (chat_read_meta(ids[i], &turns, title,
                                   sizeof(title)) != 0)
                    continue;
                /* Escape the title for the one-line reply (the
                 * unescape in chat_read_meta restored real
                 * newlines/tabs). */
                size_t pos = 0;
                esc_title[0] = '\0';
                if (payload_append(esc_title, &pos,
                                   sizeof(esc_title), title, 1) != 0)
                    esc_title[0] = '\0';
                esc_title[pos] = '\0';
                if (from_ctl) {
                    log_line("AID CHAT LIST chat=%s turns=%d %s",
                             ids[i], turns, esc_title);
                } else if (reply) {
                    char list_line[LINE_CAP];
                    snprintf(list_line, sizeof(list_line),
                             "CHAT %s %d %s\n", ids[i], turns,
                             esc_title);
                    reply(ctx, list_line);
                }
                listed++;
            }
            log_line("AID CHAT LIST chats=%d", listed);
            if (from_ctl)
                log_line("AID CHAT LIST OK chats=%d", listed);
            else if (reply) {
                snprintf(out, sizeof(out), "OK chats=%d\n", listed);
                reply(ctx, out);
            }
            return;
        }
        if (strncmp(arg, "OPEN ", 5) == 0) {
            /* P9c: reopen a persisted conversation — load it into
             * a free slot (or reuse the slot when it is already
             * open) and return its turns, newest first within the
             * OPEN budget, then the OK line with the total and the
             * shown counts. The sidebar reverses the lines for
             * display; the oldest turns are the ones the budget
             * trims, never the newest. */
            const char *id = arg + 5;
            struct chat *c = chat_find(id);
            if (!c) {
                c = chat_load(id);
                if (!c) {
                    if (from_ctl)
                        log_line("AID CHAT FAIL unknown chat %s",
                                 id);
                    else if (reply) {
                        snprintf(out, sizeof(out),
                                 "ERR unknown chat %s\n", id);
                        reply(ctx, out);
                    }
                    return;
                }
                log_line("AID CHAT OPEN chat=%s (loaded from disk)",
                         id);
            }
            if (!from_ctl && reply) {
                size_t sent = 0;
                size_t shown = 0;
                for (size_t ti = c->n_turns; ti > 0; ti--) {
                    struct chat_turn *t = &c->turns[ti - 1];
                    char hline[TASK_CAP];
                    size_t pos = 0;
                    if (payload_append(hline, &pos, sizeof(hline),
                                       "HISTORY ", 0) != 0)
                        break;
                    if (payload_append(hline, &pos, sizeof(hline),
                                       t->role == 'U' ? "user"
                                                      : "assistant",
                                       0) != 0)
                        break;
                    if (payload_append(hline, &pos, sizeof(hline),
                                       " ", 0) != 0)
                        break;
                    /* The user turn is stored raw, so it is
                     * escaped here; the assistant turn is stored
                     * already escaped. */
                    if (payload_append(hline, &pos, sizeof(hline),
                                       t->text, t->role == 'U') != 0)
                        break;
                    hline[pos] = '\0';
                    /* The budget counts the line plus its
                     * newline; stop before passing it. */
                    if (sent + pos + 1 > CHAT_OPEN_BUDGET)
                        break;
                    char hline_nl[TASK_CAP + 1];
                    size_t hn = pos;
                    memcpy(hline_nl, hline, hn);
                    hline_nl[hn++] = '\n';
                    hline_nl[hn] = '\0';
                    reply(ctx, hline_nl);
                    sent += hn;
                    shown++;
                }
                snprintf(out, sizeof(out),
                         "OK chat=%s turns=%zu shown=%zu\n", c->id,
                         c->n_turns, shown);
                reply(ctx, out);
            } else {
                log_line("AID CHAT OPEN OK chat=%s turns=%zu", c->id,
                         c->n_turns);
            }
            return;
        }
        if (strncmp(arg, "END ", 4) == 0) {
            const char *id = arg + 4;
            struct chat *c = chat_find(id);
            if (!c) {
                if (from_ctl)
                    log_line("AID CHAT FAIL unknown chat %s", id);
                else if (reply) {
                    snprintf(out, sizeof(out),
                             "ERR unknown chat %s\n", id);
                    reply(ctx, out);
                }
                return;
            }
            /* P9c: END frees the in-memory slot but keeps the
             * persisted file — closing the sidebar ends the
             * active conversation without deleting it, and the
             * list still shows it for reopening. The file is
             * already current: every turn saves at its end. */
            c->in_use = 0;
            c->n_turns = 0;
            log_line("AID CHAT END chat=%s (kept on disk)", id);
            if (from_ctl)
                log_line("AID CHAT END OK chat=%s", id);
            else if (reply) {
                snprintf(out, sizeof(out), "OK chat ended %s\n", id);
                reply(ctx, out);
            }
            return;
        }
        /* CHAT <id> <message> */
        char *sp2 = strchr(arg, ' ');
        if (!sp2) {
            if (from_ctl)
                log_line("AID CHAT FAIL usage");
            else if (reply)
                reply(ctx,
                      "ERR usage: CHAT NEW | CHAT <id> <message> | "
                      "CHAT END <id> | CHAT LIST | CHAT OPEN <id>\n");
            return;
        }
        *sp2 = '\0';
        const char *id = arg;
        const char *msg = sp2 + 1;
        while (*msg == ' ')
            msg++;
        if (!*msg) {
            if (from_ctl)
                log_line("AID CHAT FAIL usage");
            else if (reply)
                reply(ctx,
                      "ERR usage: CHAT NEW | CHAT <id> <message> | "
                      "CHAT END <id> | CHAT LIST | CHAT OPEN <id>\n");
            return;
        }
        struct chat *c = chat_find(id);
        if (!c) {
            if (from_ctl)
                log_line("AID CHAT FAIL unknown chat %s", id);
            else if (reply) {
                snprintf(out, sizeof(out), "ERR unknown chat %s\n",
                         id);
                reply(ctx, out);
            }
            return;
        }
        /* A message that starts with a well-formed HISTORY prefix
         * would read as a history line to the backend, not the task
         * — refuse it up front rather than run a turn the model
         * cannot see. */
        if (strncmp(msg, "HISTORY user ", 13) == 0 ||
            strncmp(msg, "HISTORY assistant ", 18) == 0) {
            if (from_ctl)
                log_line("AID CHAT FAIL message starts with HISTORY");
            else if (reply)
                reply(ctx,
                      "ERR message may not start with 'HISTORY user' "
                      "or 'HISTORY assistant'\n");
            return;
        }
        if (strlen(msg) >= MAX_CHAT_MSG) {
            if (from_ctl)
                log_line("AID CHAT FAIL message too long");
            else if (reply) {
                snprintf(out, sizeof(out),
                         "ERR message too long (max %d bytes)\n",
                         MAX_CHAT_MSG - 1);
                reply(ctx, out);
            }
            return;
        }
        scan_backends();
        int bi = backend_index(g_selected);
        if (bi < 0) {
            if (from_ctl)
                log_line("AID CHAT FAIL no backend selected");
            else if (reply)
                reply(ctx, "ERR no backend selected\n");
            return;
        }
        char backend_path[4096];
        snprintf(backend_path, sizeof(backend_path), "%s/%s",
                 g_backends_dir, g_backends[bi]);
        int timeout_s = BACKEND_TIMEOUT_S;
        size_t max_actions = MAX_ACTIONS;
        read_backend_limits(g_selected, &timeout_s, &max_actions);
        char backend_err[BACKEND_ERR_CAP];
        char backend_text[TEXT_CAP + 1];
        backend_text[0] = '\0';
        /* Compose the backend payload: the stored HISTORY lines
         * plus the new message. The payload must fit TASK_CAP with
         * room for run_session's "SESSION\n" prefix: drop the
         * oldest pair until it does. The newest message always
         * fits on its own; if it somehow did not, fail closed
         * rather than send a cut task. */
        char payload[TASK_CAP];
        for (;;) {
            /* chat_payload returns the payload length, or -1 when
             * it does not fit: any non-negative return is success
             * (an empty payload would be length 0, never -1). */
            if (chat_payload(c, msg, payload, sizeof(payload) - 16) >=
                0)
                break;
            if (c->n_turns == 0) {
                if (from_ctl)
                    log_line("AID CHAT FAIL message too long");
                else if (reply)
                    reply(ctx, "ERR message too long\n");
                return;
            }
            chat_drop_oldest_pair(c);
        }
        /* Store the user turn first: it is in the store before the
         * turn runs, so a mid-turn failure still leaves the
         * question asked. (It cannot overflow: the length was
         * checked above.) */
        chat_add_turn(c, 'U', msg);
        /* Phase 2 relay: a CHAT turn from the relay agent is a live
         * remote session, like SESSION — ai.relay goes "on" for the
         * run and back to "idle" when it ends. */
        if (via_relay)
            relay_set_state("on");
        snprintf(g_chat_id, sizeof(g_chat_id), "%s", c->id);
        int allowed = 0, denied = 0, failed = 0;
        char err[256];
        /* P9b: stream the turn's prose to the client as it arrives.
         * The forwarder writes each PART line to the socket the
         * moment the backend prints it; the final OK line still
         * carries the whole TEXT. A relay-driven turn gets no PARTs:
         * the relay reads one reply line, so a PART would read as
         * the answer. The control serial has no reply at all.
         * P9d: the same forwarder carries the backend's PROGRESS
         * lines — a build-loop step, forwarded the moment it
         * arrives, so the builder screen shows it live. A
         * relay-driven turn gets no PROGRESS lines either, for the
         * same one-reply-line reason. */
        struct part_fwd_ctx fwd = { reply, ctx };
        int ssrc = run_session(backend_path, payload, timeout_s,
                               max_actions, &allowed, &denied, &failed,
                               err, sizeof(err), via_relay,
                               backend_err, sizeof(backend_err),
                               backend_text, sizeof(backend_text),
                               (reply && !via_relay) ? forward_part_line
                                                     : NULL,
                               &fwd);
        g_chat_id[0] = '\0';
        if (via_relay)
            relay_set_state("idle");
        if (ssrc == -2) {
            /* Lock abort (P5): the device locked mid-turn — the
             * question was still asked, so save the user turn
             * like any other failed turn, then reply the plain
             * lock error, not a backend failure. */
            chat_save(c);
            log_line("AID CHAT FAIL device locked");
            if (!from_ctl && reply)
                reply(ctx, "ERR device locked\n");
            return;
        }
        if (ssrc != 0) {
            /* P9c: the turn ended in failure, but the question
             * was asked — save the user turn so a restart does
             * not lose it. */
            chat_save(c);
            if (from_ctl)
                log_line("AID CHAT FAIL backend %s: %s", g_selected,
                         err);
            else if (reply) {
                snprintf(out, sizeof(out),
                         "ERR backend %s failed: %s\n", g_selected,
                         err);
                reply(ctx, out);
            }
            return;
        }
        /* The turn's TEXT (if any) is the assistant's reply: store
         * it so the next turn remembers what was said. No TEXT
         * means the model acted without answering — nothing to
         * store. (It cannot overflow the slot: the backend caps
         * TEXT at TEXT_CAP.) */
        if (backend_text[0] != '\0')
            chat_add_turn(c, 'A', backend_text);
        /* P9c: save at the end of every turn — the persisted file
         * is the conversation, and the next turn (or a reopen
         * after a restart) reads it back. Best-effort: a failed
         * save is logged inside chat_save and the reply still
         * goes out. */
        chat_save(c);
        log_line("AID CHAT backend=%s%s chat=%s task=\"%s\" allowed=%d "
                 "denied=%d failed=%d",
                 g_selected, via_relay ? " via=relay" : "", c->id, msg,
                 allowed, denied, failed);
        /* The answer itself, on its own console line: the harness
         * greps it (the Terminal has no ai-chat marker — that file
         * is out of scope for this PR). Both paths log it. */
        if (backend_text[0] != '\0')
            log_line("AID CHAT TEXT %s", backend_text);
        if (from_ctl) {
            log_line("AID CHAT OK backend=%s chat=%s allowed=%d "
                     "denied=%d failed=%d%s%s",
                     g_selected, c->id, allowed, denied, failed,
                     backend_err[0] ? " error=" : "", backend_err);
        } else if (reply) {
            /* TASK_CAP: the reply carries the TEXT (up to 8 KiB)
             * plus the counts — the shared out[LINE_CAP] is too
             * small. */
            char chat_out[TASK_CAP];
            snprintf(chat_out, sizeof(chat_out),
                     "OK backend=%s allowed=%d denied=%d failed=%d%s%s%s%s\n",
                     g_selected, allowed, denied, failed,
                     backend_err[0] ? " error=" : "", backend_err,
                     backend_text[0] ? " text=" : "", backend_text);
            reply(ctx, chat_out);
        }
        return;
    }
    if (from_ctl)
        log_line("AID unknown command: %s", line);
    else if (reply)
        reply(ctx, "ERR unknown command\n");
}

/* ------------------------------------------------------------------ */
/* socket clients + main loop                                          */
/* ------------------------------------------------------------------ */

/* Phase 2 relay (INTERFACES.md): mark a client as relay-driven by
 * the peer process's exe basename — 1 iff it is "sevyn-relay".
 * SO_PEERCRED gives the peer pid; /proc/<pid>/exe gives its binary.
 * A marking signal only, not a security boundary: the grant is
 * enforced identically either way, and any root process could
 * already do anything. */
static int peer_via_relay(int fd)
{
    struct ucred cred;
    socklen_t len = sizeof(cred);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0)
        return 0;
    char exe[64];
    snprintf(exe, sizeof(exe), "/proc/%d/exe", (int)cred.pid);
    char target[4096];
    ssize_t n = readlink(exe, target, sizeof(target) - 1);
    if (n <= 0)
        return 0;
    target[n] = '\0';
    const char *base = strrchr(target, '/');
    base = base ? base + 1 : target;
    return strcmp(base, "sevyn-relay") == 0;
}

struct client {
    int fd;
    int dead;
    /* Phase 2 relay: 1 when the peer exe basename is "sevyn-relay"
     * (set at accept()); threaded to run_verb for audit marking
     * and the ai.relay transitions. */
    int via_relay;
    /* TASK_CAP: a client may send a 16 KiB ASK task line. */
    char in[TASK_CAP];
    size_t in_len;
};

#define MAX_CLIENTS_ARR MAX_CLIENTS
static struct client g_clients[MAX_CLIENTS];
static size_t g_nclients = 0;

static void socket_reply(void *ctx, const char *line)
{
    /* Replies are one short line; the client (the CLI) reads it and
     * closes. A blocking write is fine here — the peer is local and
     * the reply fits the socket buffer. */
    int fd = (int)(intptr_t)ctx;
    size_t n = strlen(line), off = 0;
    while (off < n) {
        ssize_t w = write(fd, line + off, n - off);
        if (w <= 0)
            break;
        off += (size_t)w;
    }
}

static void client_close(struct client *c)
{
    if (c->fd >= 0)
        close(c->fd);
    c->fd = -1;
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

int main(void)
{
    g_sock_path = env_or("SEVYN_AI_SOCK", DEFAULT_SOCK);
    g_ctl_path = env_or("SEVYN_AI_CTL", DEFAULT_CTL);
    g_backends_dir = env_or("SEVYN_AI_BACKENDS_DIR", DEFAULT_BACKENDS_DIR);
    g_grant_path = env_or("SEVYN_AI_GRANT", DEFAULT_GRANT);
    g_selected_path = env_or("SEVYN_AI_SELECTED", DEFAULT_SELECTED);
    g_appd_sock = env_or("SEVYN_AI_APPD_SOCK", DEFAULT_APPD_SOCK);
    g_status_sock = env_or("SEVYN_AI_STATUS_SOCK", DEFAULT_STATUS_SOCK);
    g_cli_path = env_or("SEVYN_AI_CLI", DEFAULT_CLI);
    g_god_grant_path = env_or("SEVYN_AI_GOD_GRANT", DEFAULT_GOD_GRANT);
    g_god_marker_path = env_or("SEVYN_AI_GOD_MARKER", DEFAULT_GOD_MARKER);
    g_audit_path = env_or("SEVYN_AI_AUDIT_LOG", DEFAULT_AUDIT_LOG);
    g_relay_agent_marker_path =
        env_or("SEVYN_AI_RELAY_AGENT_MARKER", DEFAULT_RELAY_AGENT_MARKER);
    g_chats_dir = env_or("SEVYN_AI_CHATS_DIR", DEFAULT_CHATS_DIR);
    g_apps_dir = env_or("SEVYN_AI_APPS_DIR", DEFAULT_APPS_DIR);
    g_action_dir = env_or("SEVYN_AI_ACTION_DIR", DEFAULT_ACTION_DIR);
    g_action_grants_path =
        env_or("SEVYN_AI_ACTION_GRANTS", DEFAULT_ACTION_GRANTS);
    g_receipts_path = env_or("SEVYN_AI_RECEIPTS", DEFAULT_RECEIPTS);
    g_memory_path = env_or("SEVYN_AI_MEMORY", DEFAULT_MEMORY);
    const char *read_root = getenv("SEVYN_AI_READ_ROOT");
    g_read_root = (read_root && *read_root) ? read_root : NULL;
    const char *write_root = getenv("SEVYN_AI_WRITE_ROOT");
    g_write_root = (write_root && *write_root) ? write_root : NULL;

    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);
    signal(SIGHUP, on_sighup);
    signal(SIGPIPE, SIG_IGN);

    g_console_fd = open("/dev/console", O_WRONLY | O_NONBLOCK);
    if (g_console_fd < 0)
        g_console_fd = -1; /* stderr only (host test rig) */

    if (load_grant() != 0)
        return 1;

    /* God mode (P2, D2): the marker survives a reboot, so the mode
     * is evaluated here, at startup — a marker left on means the
     * daemon starts under the god grant, and logs
     * "AID god mode active", never silently. A broken standard
     * grant above already refused to start; god mode does not
     * rescue it. */
    eval_god_mode();

    /* AI relay (Phase 2, design §5.3/R6): when the agent marker
     * exists the relay is enabled for this boot — log it, never
     * silently, and mark the relay idle until a session starts.
     * The daemon never SETs "off" (the CLI sets it on disable;
     * statusd's default is off). */
    if (access(g_relay_agent_marker_path, F_OK) == 0) {
        log_line("AID relay enabled");
        relay_set_state("idle");
    }

    scan_backends();
    load_selection();
    /* P9c: persisted conversations set the NEW counter above the
     * highest file, so a fresh conversation never reuses an id
     * whose file still exists. The turns themselves load lazily
     * on CHAT OPEN — loading all 16 at startup would fill every
     * in-memory slot and refuse a new conversation after a
     * restart. */
    chats_init_next();
    if (backend_index(g_selected) < 0) {
        if (g_nbackends > 0) {
            /* Stale persisted selection (a backend that no longer
             * ships): fall back to the default provider when it is
             * installed, else the first backend — never wedge on a
             * missing id. Persist the healed choice so the stale
             * file does not outlive this boot. */
            const char *fallback =
                backend_index(DEFAULT_BACKEND) >= 0
                    ? DEFAULT_BACKEND
                    : g_backends[0];
            log_line("AID selected backend %s not found; using %s",
                     g_selected, fallback);
            snprintf(g_selected, sizeof(g_selected), "%s", fallback);
            if (save_selection() != 0)
                log_line("AID could not persist healed selection %s",
                         g_selected);
        } else {
            log_line("AID warning: no backends found in %s",
                     g_backends_dir);
        }
    }
    char backends[4096];
    backends_csv(backends, sizeof(backends));

    int listen_fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (listen_fd < 0) {
        log_line("AID socket failed: %s", strerror(errno));
        return 1;
    }
    unlink(g_sock_path);
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(g_sock_path) >= sizeof(addr.sun_path)) {
        log_line("AID socket path too long");
        return 1;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", g_sock_path);
    if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        log_line("AID bind failed: %s", strerror(errno));
        return 1;
    }
    if (listen(listen_fd, 8) != 0) {
        log_line("AID listen failed: %s", strerror(errno));
        return 1;
    }
    fcntl(listen_fd, F_SETFL, O_NONBLOCK);

    /* Control serial (read-only). Missing on the host test rig until
     * the harness creates it — retry for a while, then run without
     * it (the socket still serves the CLI). */
    int ctl_fd = -1;
    for (int i = 0; i < 50 && ctl_fd < 0 && !g_stop; i++) {
        ctl_fd = open(g_ctl_path, O_RDONLY | O_NONBLOCK);
        if (ctl_fd < 0)
            usleep(100 * 1000);
    }
    if (ctl_fd < 0)
        log_line("AID no control serial %s: %s (socket only)",
                 g_ctl_path, strerror(errno));

    log_line("AID ready sock=%s ctl=%s backends=%s selected=%s",
             g_sock_path, ctl_fd >= 0 ? g_ctl_path : "(none)",
             backends, g_selected);

    char ctl_buf[TASK_CAP];
    size_t ctl_len = 0;

    while (!g_stop) {
        /* SIGHUP asked for a grant reload (P0): re-read the grant
         * file. A failed reload keeps the old grant (reload_grant
         * logs it). Checked here, in the loop, because the signal
         * handler only sets the flag. */
        if (g_reload) {
            g_reload = 0;
            reload_grant();
        }
        /* A1: consent timeout/lock withdrawal while idle (the
         * poll below wakes every 100 ms). No-op, and no lock
         * query, while nothing is parked. */
        a1_tick();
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
            nfds++;
        }
        int r = poll(pfds, (nfds_t)nfds, 100);
        if (r < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        /* Clients accepted below were NOT in this poll() set: only
         * service the clients that were polled (the M3 lesson — a
         * fresh connection's slot holds stale revents). */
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
                struct client *c = &g_clients[g_nclients++];
                memset(c, 0, sizeof(*c));
                c->fd = cfd;
                c->via_relay = peer_via_relay(cfd);
            }
        }
        idx++;
        /* Control serial. */
        if (ctl_fd >= 0 && idx < nfds && (pfds[idx].revents & POLLIN)) {
            char tmp[1024];
            ssize_t nread = read(ctl_fd, tmp, sizeof(tmp));
            if (nread == 0) {
                /* Writer went away (EOF): close the fd so poll does
                 * not spin on it. The socket still serves the CLI. */
                log_line("AID control serial closed");
                close(ctl_fd);
                ctl_fd = -1;
            } else if (nread > 0) {
                for (ssize_t i = 0; i < nread; i++) {
                    char ch = tmp[i];
                    if (ch == '\n' || ch == '\r') {
                        if (ctl_len > 0) {
                            ctl_buf[ctl_len] = '\0';
                            run_verb(ctl_buf, NULL, NULL, 1, 0);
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
                    if (nread < 0 &&
                        (errno == EAGAIN || errno == EINTR)) {
                        /* try again next loop */
                    } else {
                        client_close(c);
                        continue;
                    }
                } else {
                    for (ssize_t j = 0; j < nread; j++) {
                        char ch = tmp[j];
                        if (ch == '\n' || ch == '\r') {
                            if (c->in_len > 0) {
                                c->in[c->in_len] = '\0';
                                run_verb(c->in, socket_reply,
                                         (void *)(intptr_t)c->fd, 0,
                                         c->via_relay);
                                c->in_len = 0;
                            }
                        } else if (c->in_len + 1 < sizeof(c->in)) {
                            c->in[c->in_len++] = ch;
                        }
                    }
                }
            }
        }
        compact_clients();
    }

    log_line("AID stopping");
    close(listen_fd);
    unlink(g_sock_path);
    if (ctl_fd >= 0)
        close(ctl_fd);
    return 0;
}
