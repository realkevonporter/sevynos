/* SevynOS v2 AI — gemini-ai backend (P9f).
 *
 * A local bridge process between sevyn-aid and the Gemini API. It
 * speaks the backend protocol (DESIGN.md §0.2): one task line on
 * stdin, action lines on stdout, ending with END. The daemon spawns
 * it per ASK, grant-checks every action line it emits, and executes
 * the allowed ones.
 *
 * How it works: it reads the task + a bounded device snapshot, calls
 * the Gemini API (generateContent, with function calling) and
 * iterates plan -> act -> observe -> re-plan, up to a few API rounds.
 * READ tool calls are executed here immediately (the backend reads
 * the file and feeds the content back to the model); every other
 * tool call becomes a final action line for the daemon.
 *
 * Endpoint (resolved in P9f): Gemini API, base URL
 * https://generativelanguage.googleapis.com/v1beta, auth
 * `x-goog-api-key: <key>`, model gemini-3.5-flash-lite (the
 * free-tier Flash-Lite model; GEMINI_MODEL overrides it — model
 * ids rotate, so the id is config, not code). The backend talks to exactly ONE
 * host (generativelanguage.googleapis.com) — the endpoint
 * allow-list rule (§1.2). The base URL comes from GEMINI_API_BASE
 * (default the Gemini API); the host tests point it at a fake API
 * on loopback, so no real key or network is ever needed in CI.
 *
 * Auth: the key is read from /data/ai/gemini-key (0600, root-only),
 * env override SEVYN_GEMINI_KEY_FILE for tests. No key -> a clear
 * "no Gemini API key configured" failure (an ERR chatter line + END),
 * not a crash. The key is never printed, never logged, never in the
 * image or in git. The key travels as an `x-goog-api-key` header,
 * never in the URL — a key in a query string would land in logs.
 *
 * The wire shape is Gemini's, not Chat Completions: the agent loop
 * keeps its conversation in the Chat Completions shape (the same
 * shape muse-ai keeps — system / user / assistant-with-tool_calls
 * / tool messages), and build_request translates it to Gemini's
 * shape (systemInstruction + contents with user / model / function
 * roles, tools as functionDeclarations). Responses parse
 * candidates[0].content.parts: text parts are the model's prose,
 * functionCall parts are the tool calls. Gemini returns no call
 * ids, so the backend synthesises call_0, call_1, ... per round in
 * part order; the tool-result messages carry those ids back, and
 * the translation recovers each call's name from the assistant
 * message that made it. Gemini 3 functionCall parts carry a
 * part-level thoughtSignature that must be echoed back exactly on
 * the next request or the API answers HTTP 400 — it rides through
 * the stream accumulator, the parsed tool call, and the assistant
 * history message (as thought_signature) into build_request. A
 * first call with no preserved signature (transferred/legacy
 * history) gets Google's documented dummy,
 * skip_thought_signature_validator, as a last resort.
 *
 * Fail-closed, always: offline / unreachable / bad key / malformed
 * API response / too many actions -> no action lines, END, and the
 * daemon reports allowed=0. The backend NEVER invents actions,
 * never falls back to a stub, never queues a task.
 *
 * Streaming (P9b): every call asks for :streamGenerateContent
 * with alt=sse and reads the response as server-sent events, so
 * the model's prose reaches the user while it is still being
 * written. Each candidates[0].content.parts[].text fragment is
 * forwarded at once as a `PART <escaped>` line (same escaping as
 * TEXT, split so no PART line passes 2048 bytes, and silent past
 * TEXT_CAP — the final TEXT caps the answer anyway); the daemon
 * carries the PARTs to the sidebar, which renders them as they
 * arrive. Function calls arrive whole in one event (the REST
 * stream carries each functionCall.args as one complete JSON
 * object, never as string fragments), so each call gets its own
 * slot in arrival order; no PART is ever an action: the actions
 * still land at the end of the turn, after the model finishes, and
 * the final TEXT line is still emitted exactly as before. A server
 * that ignores the stream and answers with one plain JSON body
 * falls back to the old path — no PARTs, same parse. The 300 s
 * daemon budget and the 60 s per-call timeout do not change: a gap
 * between SSE events longer than the per-call timeout still ends
 * the call.
 *
 * Build progress (P9d): in session mode (the sidebar's chat turns)
 * the describe-it → AI-builds-it loop reports its steps as they
 * happen, one `PROGRESS <stage> <detail>` line each — files written,
 * bundle built, installed — plus the manifest's name, version, colour
 * and glyph for the builder screen's preview, and a `failed` line
 * when a loop step's RESULT is DENIED or FAILED. The daemon forwards
 * PROGRESS lines to the CHAT client like PART lines; they are never
 * actions, never grant-checked, and never counted. ASK mode emits
 * none: its actions land at the end, with no live turn to report
 * into. The god gate does not change: the loop's tools are god-only,
 * so progress only ever reports a loop the user was allowed to run.
 *
 * Bounds (P0): task line 16 KiB; per-read cap 64 KiB; per-ASK read
 * budget 256 KiB; at most 64 actions per ASK; at most 4 API rounds;
 * 60 s per API call (the daemon's 300 s per-backend timeout is the
 * backstop); response body capped at 512 KiB.
 *
 * Build: gcc -O2 -Wall -Wextra, libc + OpenSSL + the M3 JSON parser.
 * The daemon's sevyn-aid.c links the same json.c.
 */

#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <poll.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include "json.h"

/* ------------------------------------------------------------------ */
/* constants                                                           */
/* ------------------------------------------------------------------ */

#define TASK_CAP 16384        /* ASK task line, matches the daemon */
#define READ_CAP 65536        /* per-read cap (§1.6) */
#define READ_BUDGET (256 * 1024) /* per-ASK read budget (§1.6) */
#define MAX_ACTIONS 64        /* per-ASK action cap (gemini-ai.limits) */
#define MAX_API_ROUNDS 4      /* plan -> act -> observe -> re-plan */
#define MAX_SESSION_ROUNDS 16 /* session agent loop cap (P1, §1.4.1) */
#define API_TIMEOUT_S 60      /* per API call (daemon allows 300 s) */
#define SESSION_RESULT_TIMEOUT_S 300 /* wait for a daemon RESULT (P1):
                                      * the daemon's per-action budget
                                      * for gemini-ai, so a RESULT that
                                      * never comes ends the session
                                      * instead of hanging it. */
#define ACTION_LINE_CAP 2048  /* daemon action-line cap (LINE_CAP) */
#define RESP_CAP (512 * 1024) /* API response body cap */
/* The final prose answer (phase 3, B1): the model answers in text
 * when it calls no tools; that text is carried to the daemon as one
 * escaped TEXT line, capped here so the daemon's reply (TASK_CAP)
 * always fits it. The daemon stashes it in a TEXT_CAP+1 slot. */
#define TEXT_CAP (8 * 1024)
/* Conversation history (phase 3, B1): the daemon may send HISTORY
 * lines before the task. The backend keeps at most this many turns
 * and this many bytes total, oldest first — the daemon already
 * drops oldest pairs to fit TASK_CAP, so these are a second,
 * backend-side bound. */
#define HISTORY_MAX_TURNS 32
#define HISTORY_CAP (32 * 1024)
#define KEY_MAX 512           /* API key, trimmed */
#define SNAPSHOT_CAP (8 * 1024) /* device snapshot in the prompt */
#define PRISTINE_PREFIX "/usr/share/sevyn/pristine/"

#define DEFAULT_API_BASE "https://generativelanguage.googleapis.com/v1beta"
#define DEFAULT_MODEL "gemini-3.5-flash-lite"
#define DEFAULT_KEY_FILE "/data/ai/gemini-key"
#define DEFAULT_CA_BUNDLE "/etc/ssl/certs/ca-certificates.crt"
#define DEFAULT_GRANT "/usr/share/sevyn/ai/grant.json"
#define DEFAULT_GOD_GRANT "/data/ai/grant-god.json"
#define DEFAULT_GOD_MARKER "/data/ai/god-mode.json"
#define DEFAULT_SETTINGS "/data/settings.json"
#define DEFAULT_REGISTRY "/var/lib/sevyn/apps/registry.json"
#define DEFAULT_AID_LOG "/data/logs/aid.log"

/* ------------------------------------------------------------------ */
/* growable string buffer (for building request JSON)                 */
/* ------------------------------------------------------------------ */

struct strbuf {
    char *data;
    size_t len;
    size_t cap;
};

static int sb_init(struct strbuf *sb)
{
    sb->cap = 4096;
    sb->len = 0;
    sb->data = malloc(sb->cap);
    if (!sb->data)
        return -1;
    sb->data[0] = '\0';
    return 0;
}

static void sb_free(struct strbuf *sb)
{
    free(sb->data);
    sb->data = NULL;
    sb->len = sb->cap = 0;
}

static int sb_reserve(struct strbuf *sb, size_t extra)
{
    if (sb->len + extra + 1 <= sb->cap)
        return 0;
    size_t ncap = sb->cap;
    while (ncap < sb->len + extra + 1)
        ncap *= 2;
    char *nd = realloc(sb->data, ncap);
    if (!nd)
        return -1;
    sb->data = nd;
    sb->cap = ncap;
    return 0;
}

static int sb_append(struct strbuf *sb, const char *s)
{
    size_t n = strlen(s);
    if (sb_reserve(sb, n) != 0)
        return -1;
    memcpy(sb->data + sb->len, s, n + 1);
    sb->len += n;
    return 0;
}

/* Append s JSON-escaped (no surrounding quotes). */
static int sb_append_esc(struct strbuf *sb, const char *s)
{
    char *e = json_escape(s ? s : "");
    if (!e)
        return -1;
    int rc = sb_append(sb, e);
    free(e);
    return rc;
}

static int sb_appendf(struct strbuf *sb, const char *fmt, ...)
{
    char tmp[4096];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    if (n < 0)
        return -1;
    if ((size_t)n >= sizeof(tmp))
        return -1;
    return sb_append(sb, tmp);
}

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

static const char *env_or(const char *name, const char *dflt)
{
    const char *v = getenv(name);
    return (v && *v) ? v : dflt;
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

/* Read one line from stdin (fd 0) with a deadline, unbuffered.
 * stdin is a pipe from the daemon: the daemon writes the task line,
 * then (in session mode) a RESULT line after each action — so the
 * read must NOT use buffered stdio (fgets), which could swallow a
 * RESULT line into its buffer while this code waits on the next
 * one. Returns malloc'd text without the trailing newline, or NULL
 * on EOF / timeout / error. A line longer than the buffer is
 * truncated, not fatal. */
static char *read_line_timeout(int timeout_s)
{
    char *buf = malloc(TASK_CAP + 2);
    if (!buf)
        return NULL;
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += timeout_s;
    size_t llen = 0;
    for (;;) {
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        long remain_ms = (deadline.tv_sec - now.tv_sec) * 1000 +
                         (deadline.tv_nsec - now.tv_nsec) / 1000000;
        if (remain_ms <= 0) {
            free(buf);
            return NULL;
        }
        struct pollfd pfd = { .fd = STDIN_FILENO, .events = POLLIN };
        int pr = poll(&pfd, 1, (int)remain_ms);
        if (pr < 0) {
            if (errno == EINTR)
                continue;
            free(buf);
            return NULL;
        }
        if (pr == 0) {
            free(buf);
            return NULL;
        }
        char c;
        ssize_t r = read(STDIN_FILENO, &c, 1);
        if (r == 0) {
            free(buf);
            return NULL;
        }
        if (r < 0) {
            if (errno == EINTR)
                continue;
            free(buf);
            return NULL;
        }
        if (c == '\n') {
            buf[llen] = '\0';
            return buf;
        }
        if (llen + 1 < TASK_CAP + 2)
            buf[llen++] = c;
    }
}

/* ------------------------------------------------------------------ */
/* key                                                                 */
/* ------------------------------------------------------------------ */

/* Read the Gemini API key: the file holds the bare key (one line,
 * trailing whitespace trimmed). Returns malloc'd key or NULL when
 * there is no key — a missing key is a configuration state, not an
 * error, and the caller reports it clearly. The key is never printed. */
static char *read_key(void)
{
    const char *path = env_or("SEVYN_GEMINI_KEY_FILE", DEFAULT_KEY_FILE);
    char *text = read_file_cap(path, KEY_MAX);
    if (!text)
        return NULL;
    /* Trim trailing whitespace/newlines. */
    size_t n = strlen(text);
    while (n > 0 && (text[n - 1] == '\n' || text[n - 1] == '\r' ||
                     text[n - 1] == ' ' || text[n - 1] == '\t'))
        text[--n] = '\0';
    /* Trim leading whitespace. */
    char *p = text;
    while (*p == ' ' || *p == '\t')
        p++;
    if (p != text)
        memmove(text, p, strlen(p) + 1);
    if (text[0] == '\0') {
        free(text);
        return NULL;
    }
    return text;
}

/* ------------------------------------------------------------------ */
/* grant + snapshot (context per ASK, §1.6)                            */
/* ------------------------------------------------------------------ */

/* God mode (P2, design §2.4): the live grant is the god one only when
 * the marker says god_mode is true AND the god grant parses — the
 * daemon's eval_god_mode() rule, mirrored here so the model is told
 * the grant that actually governs this ASK. A missing marker, an
 * unparseable marker, or an unparseable god grant means standard
 * mode. Evaluated once per ASK/session start; an in-flight ASK
 * finishes under the grant it started with (design §2.5). The env
 * names match the daemon's, so the backend inherits them (the daemon
 * spawns it); the host tests flip god mode by pointing them at tmp
 * files. */
static int g_god_mode = 0;

static int god_mode_on(void)
{
    const char *marker_path =
        env_or("SEVYN_AI_GOD_MARKER", DEFAULT_GOD_MARKER);
    char *text = read_file_cap(marker_path, 4096);
    if (!text)
        return 0;
    char err[256];
    jval_t *root = json_parse(text, err, sizeof(err));
    free(text);
    if (!root)
        return 0;
    int on = json_bool(json_obj_get(root, "god_mode"), 0);
    json_free(root);
    if (!on)
        return 0;
    /* The god grant must parse too — otherwise the daemon falls back
     * to standard, and so must this prompt. */
    const char *grant_path =
        env_or("SEVYN_AI_GOD_GRANT", DEFAULT_GOD_GRANT);
    char *gtext = read_file_cap(grant_path, 65536);
    if (!gtext)
        return 0;
    jval_t *groot = json_parse(gtext, err, sizeof(err));
    free(gtext);
    if (!groot)
        return 0;
    const jval_t *perms = json_obj_get(groot, "permissions");
    int ok = perms && perms->type == J_ARR;
    json_free(groot);
    return ok;
}

/* Read one grant file and return a comma-separated permission list
 * (malloc'd). Best-effort: an unreadable grant yields "unknown" —
 * the daemon is the authority on the grant, not this list; it is
 * only here so the model prefers actions the grant allows. */
static char *grant_csv_from(const char *path)
{
    char *text = read_file_cap(path, 65536);
    if (!text)
        return strdup("unknown");
    char err[256];
    jval_t *root = json_parse(text, err, sizeof(err));
    if (!root) {
        free(text);
        return strdup("unknown");
    }
    const jval_t *perms = json_obj_get(root, "permissions");
    struct strbuf sb;
    if (!perms || perms->type != J_ARR || sb_init(&sb) != 0) {
        json_free(root);
        free(text);
        return strdup("unknown");
    }
    size_t n = json_arr_len(perms);
    for (size_t i = 0; i < n; i++) {
        const char *s = json_str(json_arr_get(perms, i));
        if (!s)
            continue;
        if (sb.len > 0)
            sb_append(&sb, ",");
        sb_append(&sb, s);
    }
    json_free(root);
    free(text);
    if (sb.len == 0) {
        sb_free(&sb);
        return strdup("none");
    }
    return sb.data;
}

/* The grant that governs this ASK: the god grant when god mode is
 * on, the standard grant otherwise. */
static char *grant_csv(void)
{
    if (g_god_mode)
        return grant_csv_from(
            env_or("SEVYN_AI_GOD_GRANT", DEFAULT_GOD_GRANT));
    return grant_csv_from(env_or("SEVYN_AI_GRANT", DEFAULT_GRANT));
}

/* Append the last `lines` lines of a file (best-effort) to sb. */
static void sb_append_tail(struct strbuf *sb, const char *path,
                           size_t lines, size_t max_bytes)
{
    char *text = read_file_cap(path, max_bytes * 2);
    if (!text) {
        sb_append(sb, "(unavailable)");
        return;
    }
    /* Find the start of the last `lines` lines. */
    size_t total = strlen(text);
    size_t start = 0, count = 0;
    for (size_t i = total; i > 0; i--) {
        if (text[i - 1] == '\n') {
            count++;
            if (count >= lines) {
                start = i;
                break;
            }
        }
    }
    const char *tail = text + start;
    size_t n = strlen(tail);
    if (n > max_bytes)
        tail += n - max_bytes;
    sb_append(sb, tail);
    free(text);
}

/* Build the bounded device snapshot (§1.6): settings, the app
 * registry (truncated), and the last ~50 AID log lines. Everything
 * is best-effort — a missing file reads "(unavailable)", never an
 * error. No user files, message history, or call history. */
static char *build_snapshot(void)
{
    struct strbuf sb;
    if (sb_init(&sb) != 0)
        return strdup("(snapshot unavailable)");
    sb_append(&sb, "Settings: ");
    char *settings = read_file_cap(
        env_or("SEVYN_AI_SETTINGS", DEFAULT_SETTINGS), 4096);
    if (settings) {
        sb_append(&sb, settings);
        free(settings);
    } else {
        sb_append(&sb, "(unavailable)");
    }
    sb_append(&sb, "\nApp registry: ");
    char *reg = read_file_cap(
        env_or("SEVYN_AI_REGISTRY", DEFAULT_REGISTRY), 2048);
    if (reg) {
        sb_append(&sb, reg);
        free(reg);
    } else {
        sb_append(&sb, "(unavailable)");
    }
    sb_append(&sb, "\nRecent AID log:\n");
    sb_append_tail(&sb, env_or("SEVYN_AI_LOG", DEFAULT_AID_LOG), 50,
                   4096);
    if (sb.len > SNAPSHOT_CAP)
        sb.data[SNAPSHOT_CAP] = '\0';
    return sb.data;
}

/* ------------------------------------------------------------------ */
/* READ (backend-side, phase 1)                                        */
/* ------------------------------------------------------------------ */

/* The same bounds as the daemon's READ executor: absolute path only,
 * under /data/ or /var/lib/sevyn/, no ".." traversal, regular file
 * only, 64 KiB per read. A read that would exceed the per-ASK budget
 * is refused before it happens. Returns malloc'd content (or NULL
 * with a one-line reason in err). The caller emits a READ action
 * line for every successful read, so the fetch lands in the daemon's
 * audit trail. */
static size_t g_read_total = 0;

static int read_path_allowed(const char *path)
{
    if (!path || path[0] != '/')
        return 0;
    if (strstr(path, "..") != NULL)
        return 0;
    /* A path with whitespace can never survive the daemon's
     * single-token action parse — the first word would become the
     * path and the rest the content. Refuse it here so the model
     * gets a fast error instead of acting on the wrong file. */
    if (strpbrk(path, " \t\n\r") != NULL)
        return 0;
    /* Test-only override (SEVYN_AI_READ_ROOT): when set, READ may
     * only touch paths under it (the host test cannot write /data).
     * Unset in production, where the /data/ + /var/lib/sevyn/
     * roots apply. The daemon enforces the same override. */
    const char *root = getenv("SEVYN_AI_READ_ROOT");
    if (root && *root) {
        size_t n = strlen(root);
        return strncmp(path, root, n) == 0 && path[n] == '/';
    }
    if (strncmp(path, "/data/", 6) != 0 &&
        strncmp(path, "/var/lib/sevyn/", 15) != 0)
        return 0;
    return 1;
}

static char *backend_read(const char *path, char *err, size_t errcap)
{
    if (!read_path_allowed(path)) {
        snprintf(err, errcap, "path not allowed: %s", path);
        return NULL;
    }
    struct stat st;
    if (stat(path, &st) != 0) {
        snprintf(err, errcap, "cannot stat %s: %s", path,
                 strerror(errno));
        return NULL;
    }
    if (!S_ISREG(st.st_mode)) {
        snprintf(err, errcap, "not a regular file: %s", path);
        return NULL;
    }
    /* Over the per-read cap: refuse, don't truncate — a truncated
     * prefix would mislead the model into thinking it read the whole
     * file. The refusal is local (no API call is needed to decide). */
    if (st.st_size > (off_t)READ_CAP) {
        snprintf(err, errcap, "file over the 64 KiB read cap: %s", path);
        return NULL;
    }
    if (g_read_total + READ_CAP > READ_BUDGET) {
        snprintf(err, errcap, "per-ASK read budget exhausted");
        return NULL;
    }
    char *content = read_file_cap(path, READ_CAP);
    if (!content) {
        snprintf(err, errcap, "cannot read %s: %s", path,
                 strerror(errno));
        return NULL;
    }
    g_read_total += strlen(content);
    return content;
}

/* WRITE validation (P1, §1.4.3): mirrors the daemon's bounds, so
 * the model gets a fast local refusal instead of emitting an
 * action the daemon will deny. The daemon re-validates as the
 * authority — this is a fast path, not the boundary. */
static int write_path_allowed(const char *path)
{
    if (!path || path[0] != '/')
        return 0;
    if (strstr(path, "..") != NULL)
        return 0;
    /* Same whitespace rule as read_path_allowed: a path with
     * whitespace would be split by the daemon's single-token parse,
     * so the write would land on the wrong file. */
    if (strpbrk(path, " \t\n\r") != NULL)
        return 0;
    if (strncmp(path, PRISTINE_PREFIX,
                sizeof(PRISTINE_PREFIX) - 1) == 0)
        return 0;
    const char *root = getenv("SEVYN_AI_WRITE_ROOT");
    if (root && *root) {
        size_t n = strlen(root);
        return strncmp(path, root, n) == 0 && path[n] == '/';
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
static int app_workspace_prefix(char *buf, size_t cap)
{
    const char *root = getenv("SEVYN_AI_WRITE_ROOT");
    int n;
    if (root && *root) {
        size_t rn = strlen(root);
        if (rn > 0 && root[rn - 1] == '/')
            n = snprintf(buf, cap, "%sai/apps/", root);
        else
            n = snprintf(buf, cap, "%s/ai/apps/", root);
    } else {
        n = snprintf(buf, cap, "/data/ai/apps/");
    }
    if (n < 0 || (size_t)n >= cap)
        return -1;
    return 0;
}

static int under_app_workspace(const char *path)
{
    char prefix[192];
    if (app_workspace_prefix(prefix, sizeof(prefix)) != 0)
        return 0;
    return strncmp(path, prefix, strlen(prefix)) == 0;
}

/* P9d — build progress (the app-builder screen). In session mode
 * (the sidebar's chat turns) the loop's steps are reported as they
 * happen, one PROGRESS line each, so the screen can show the build
 * progressing instead of a silent wait:
 *   PROGRESS writing <id> <relpath>   a file under the app dir
 *   PROGRESS building <id>            `app build` sent
 *   PROGRESS built <id>               the build's RESULT was OK
 *   PROGRESS installing <id>          INSTALL sent
 *   PROGRESS installed <id>           the install's RESULT was OK,
 *     then appname / appversion / appcolor / appglyph, one line
 *     each, carrying the manifest fields (below) for the preview
 *   PROGRESS failed <reason>          a loop step's RESULT was
 *     DENIED or FAILED (the reason is the RESULT's own detail)
 * A PROGRESS line is not an action: the daemon forwards it to the
 * CHAT client like a PART line (P9b's path) and never grant-checks
 * or counts it. Only the loop's steps report — a WRITE elsewhere,
 * a non-build EXEC, or an INSTALL of another bundle stays silent.
 * ASK mode emits none: its actions land at the end, with no live
 * turn to report into. A progress line is best-effort and never
 * fatal: when a detail cannot be escaped the line is dropped and
 * the action still runs. */

/* Split a workspace file path into the app id and the path inside
 * the app dir: "<prefix><id>/<rel>" -> id, rel. Returns 1 only for
 * a file inside an app dir (a bare <id> with no file under it is
 * not a loop step). The id is one path segment, so it never holds
 * whitespace — the WRITE rule already forbids that. */
static int app_build_file(const char *path, char *id, size_t idcap,
                          const char **rel_out)
{
    char prefix[192];
    if (app_workspace_prefix(prefix, sizeof(prefix)) != 0)
        return 0;
    size_t n = strlen(prefix);
    if (strncmp(path, prefix, n) != 0)
        return 0;
    const char *rest = path + n; /* "<id>/<rel>" */
    const char *slash = strchr(rest, '/');
    if (!slash || slash == rest)
        return 0;
    size_t idlen = (size_t)(slash - rest);
    if (idlen == 0 || idlen >= idcap || slash[1] == '\0')
        return 0;
    memcpy(id, rest, idlen);
    id[idlen] = '\0';
    *rel_out = slash + 1;
    return 1;
}

/* The app dir itself: "<prefix><id>" (the `app build` source) ->
 * id. Returns 1 only when the path is exactly one segment under
 * the workspace. */
static int app_dir_id(const char *path, char *id, size_t idcap)
{
    char prefix[192];
    if (app_workspace_prefix(prefix, sizeof(prefix)) != 0)
        return 0;
    size_t n = strlen(prefix);
    if (strncmp(path, prefix, n) != 0)
        return 0;
    const char *rest = path + n; /* "<id>" */
    if (rest[0] == '\0' || strchr(rest, '/') != NULL)
        return 0;
    size_t idlen = strlen(rest);
    if (idlen >= idcap)
        return 0;
    memcpy(id, rest, idlen + 1);
    return 1;
}

/* An installed bundle: "<prefix><id>.sevyn" -> id. Returns 1 only
 * for a bundle directly under the workspace. */
static int app_bundle_id(const char *path, char *id, size_t idcap)
{
    char prefix[192];
    if (app_workspace_prefix(prefix, sizeof(prefix)) != 0)
        return 0;
    size_t n = strlen(prefix);
    if (strncmp(path, prefix, n) != 0)
        return 0;
    const char *rest = path + n; /* "<id>.sevyn" */
    const char *dot = strrchr(rest, '.');
    if (!dot || strcmp(dot, ".sevyn") != 0)
        return 0;
    if (strchr(rest, '/') != NULL)
        return 0;
    size_t idlen = (size_t)(dot - rest);
    if (idlen == 0 || idlen >= idcap)
        return 0;
    memcpy(id, rest, idlen);
    id[idlen] = '\0';
    return 1;
}

/* The built app's preview (P9d): name, version, colour and glyph
 * from the manifest.json the model writes — the loader's manifest
 * has no description field (id, name, version, color, glyph,
 * permissions, singleInstance, renderer), so the preview's
 * description is the model's own closing prose (the turn's TEXT),
 * not a manifest field. Kept for the install step, which reports
 * them with the PROGRESS installed line. Bounded copies; a missing
 * or malformed field stays empty and its line is skipped. */
static char g_build_name[129];
static char g_build_version[65];
static char g_build_color[32];
static char g_build_glyph[16];

/* One JSON string field out of a manifest: `"key": "value"`, with
 * \" and \\ escapes. Only a field at an object boundary counts
 * (the match must follow '{', ',' or whitespace), so a `"name"`
 * inside another value cannot match. Returns 1 when found. */
static int manifest_field(const char *json, const char *key, char *out,
                          size_t cap)
{
    char pat[32];
    if (snprintf(pat, sizeof(pat), "\"%s\"", key) >= (int)sizeof(pat))
        return 0;
    const char *p = strstr(json, pat);
    if (!p)
        return 0;
    if (p != json && p[-1] != '{' && p[-1] != ',' && p[-1] != ' ' &&
        p[-1] != '\t' && p[-1] != '\n')
        return 0;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t')
        p++;
    if (*p != ':')
        return 0;
    p++;
    while (*p == ' ' || *p == '\t')
        p++;
    if (*p != '"')
        return 0;
    p++;
    size_t w = 0;
    while (*p && *p != '"' && w + 1 < cap) {
        if (*p == '\\' && p[1] == '"') {
            out[w++] = '"';
            p += 2;
        } else if (*p == '\\' && p[1] == '\\') {
            out[w++] = '\\';
            p += 2;
        } else if (*p == '\\' && p[1] == 'n') {
            out[w++] = '\n';
            p += 2;
        } else if (*p == '\\' && p[1] == 't') {
            out[w++] = '\t';
            p += 2;
        } else {
            out[w++] = *p++;
        }
    }
    out[w] = '\0';
    return 1;
}

static void capture_manifest(const char *content)
{
    manifest_field(content, "name", g_build_name,
                   sizeof(g_build_name));
    manifest_field(content, "version", g_build_version,
                   sizeof(g_build_version));
    manifest_field(content, "color", g_build_color,
                   sizeof(g_build_color));
    manifest_field(content, "glyph", g_build_glyph,
                   sizeof(g_build_glyph));
}

/* Emit one PROGRESS line, flushed at once (P9d). The detail is
 * already escaped where it needs to be (free text — a reason, a
 * name — goes through escape_write_content first, so a newline in
 * it can never split the protocol line); ids and relpaths hold no
 * whitespace by the WRITE rule, so they pass through plain. The
 * line is capped at the daemon's action-line cap. */
static void emit_progress(const char *stage, const char *detail)
{
    char buf[ACTION_LINE_CAP];
    int n;
    if (!detail || detail[0] == '\0')
        n = snprintf(buf, sizeof(buf), "PROGRESS %s\n", stage);
    else
        n = snprintf(buf, sizeof(buf), "PROGRESS %s %s\n", stage,
                     detail);
    if (n > 0) {
        fputs(buf, stdout);
        fflush(stdout);
    }
}

/* Report one captured manifest field with the install step: the
 * field is escaped, then emitted as its own PROGRESS line. Skipped
 * when the field is empty. (escape_write_content is defined below,
 * with the other WRITE helpers.) */
static char *escape_write_content(const char *content);

static void emit_manifest_field(const char *stage, const char *value)
{
    if (!value || value[0] == '\0')
        return;
    char *esc = escape_write_content(value);
    if (!esc)
        return;
    emit_progress(stage, esc);
    free(esc);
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

/* Validate a WRITE before emitting it: path allowed, and (when the
 * file exists) a regular file within the read cap, so the model
 * does not replace a file it could not have fully read. A new file
 * needs an existing parent directory. Returns 0 with reason in err
 * on refusal, 1 when the write may be emitted. */
static int write_precheck(const char *path, char *err, size_t errcap)
{
    if (!write_path_allowed(path)) {
        snprintf(err, errcap, "path not allowed: %s", path);
        return 0;
    }
    /* The daemon's action line carries the path as one token of at
     * most 127 chars (parse_action) — a longer path can never be
     * emitted, so refuse it here with a fast error. */
    size_t plen = strlen(path);
    if (plen >= 128) {
        snprintf(err, errcap, "path too long: %.100s", path);
        return 0;
    }
    struct stat st;
    if (stat(path, &st) == 0) {
        if (!S_ISREG(st.st_mode)) {
            snprintf(err, errcap, "not a regular file: %s", path);
            return 0;
        }
        if (st.st_size > (off_t)READ_CAP) {
            snprintf(err, errcap,
                     "file over the 64 KiB cap: %s", path);
            return 0;
        }
        return 1;
    }
    char parent[128];
    memcpy(parent, path, plen + 1);
    char *slash = strrchr(parent, '/');
    if (!slash || slash == parent) {
        snprintf(err, errcap, "bad parent for %s", path);
        return 0;
    }
    *slash = '\0';
    struct stat pst;
    if (stat(parent, &pst) != 0 || !S_ISDIR(pst.st_mode)) {
        /* App-build workspace: a new app's source dir may not
         * exist yet — create the missing parent chain there.
         * Everywhere else a missing parent is still a refusal,
         * and a non-directory in the way is never replaced. */
        if (stat(parent, &pst) != 0 && under_app_workspace(path) &&
            mkdir_p(parent) == 0 &&
            stat(parent, &pst) == 0 && S_ISDIR(pst.st_mode))
            return 1;
        snprintf(err, errcap, "parent directory missing: %s", parent);
        return 0;
    }
    return 1;
}

/* Escape WRITE content for the action line: \ -> \\, newline ->
 * \n, tab -> \t. Returns malloc'd text. */
static char *escape_write_content(const char *content)
{
    size_t n = strlen(content);
    char *out = malloc(n * 2 + 1);
    if (!out)
        return NULL;
    size_t w = 0;
    for (size_t i = 0; i < n; i++) {
        char c = content[i];
        if (c == '\\') {
            out[w++] = '\\';
            out[w++] = '\\';
        } else if (c == '\n') {
            out[w++] = '\\';
            out[w++] = 'n';
        } else if (c == '\t') {
            out[w++] = '\\';
            out[w++] = 't';
        } else {
            out[w++] = c;
        }
    }
    out[w] = '\0';
    return out;
}

/* Inverse of escape_write_content: \\ -> \, \n -> newline,
 * \t -> tab. Any other backslash is kept as-is (the daemon only
 * ever sends the three escapes above). Returns malloc'd text. */
static char *unescape_write_content(const char *content)
{
    size_t n = strlen(content);
    char *out = malloc(n + 1);
    if (!out)
        return NULL;
    size_t w = 0;
    for (size_t i = 0; i < n; i++) {
        if (content[i] == '\\' && i + 1 < n) {
            char e = content[i + 1];
            if (e == 'n') {
                out[w++] = '\n';
                i++;
            } else if (e == 't') {
                out[w++] = '\t';
                i++;
            } else if (e == '\\') {
                out[w++] = '\\';
                i++;
            } else {
                out[w++] = content[i];
            }
        } else {
            out[w++] = content[i];
        }
    }
    out[w] = '\0';
    return out;
}

/* Truncate an escaped TEXT to TEXT_CAP bytes, never splitting an
 * escape pair, and mark the cut with "...". The input is already
 * escaped; the output fits the daemon's stash whole. Returns
 * malloc'd text. */
static char *cap_text(const char *esc)
{
    size_t n = strlen(esc);
    if (n <= TEXT_CAP)
        return strdup(esc);
    size_t cut = TEXT_CAP - 3; /* room for "..." */
    /* A run of backslashes ending at cut-1: odd means the last one
     * starts a pair whose partner is cut off — back off one. */
    size_t bs = 0;
    while (cut > bs && esc[cut - 1 - bs] == '\\')
        bs++;
    if (bs % 2 == 1)
        cut--;
    char *out = malloc(cut + 3 + 1);
    if (!out)
        return NULL;
    memcpy(out, esc, cut);
    memcpy(out + cut, "...", 4);
    return out;
}

/* ------------------------------------------------------------------ */
/* HTTP client (POST JSON, read the response)                         */
/* ------------------------------------------------------------------ */

/* A minimal HTTP/1.1 client: POST a JSON body, read the response.
 * Supports http:// (plain, for the loopback mock in tests) and
 * https:// (OpenSSL, for the real Model API). Handles Content-Length
 * and chunked bodies. The response body is capped at RESP_CAP;
 * anything larger is an error — fail-closed, never a partial parse.
 * The socket has a connect + read/write timeout (API_TIMEOUT_S), so
 * a hung API call cannot stall the backend past the daemon's limit.
 *
 * The read is incremental, not read-to-EOF (P9b): headers are read
 * first, then each decoded body byte-range is handed to a callback
 * as it arrives, so a streamed (SSE) response reaches the caller
 * while it is still flowing. http_post_stream passes the SSE feeder
 * below; the reader still accumulates the whole body (capped at
 * RESP_CAP) alongside it, so a server that answers with one plain
 * JSON body instead of SSE parses exactly as before. */

struct http_resp {
    int status; /* HTTP status, or -1 on transport error */
    char *body; /* malloc'd, NUL-terminated (NULL on error) */
    size_t body_len;
    char err[256];
};

static int set_timeouts(int fd, int timeout_s)
{
    struct timeval tv;
    tv.tv_sec = timeout_s;
    tv.tv_usec = 0;
    if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) != 0)
        return -1;
    if (setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) != 0)
        return -1;
    return 0;
}

/* Connect with a timeout (non-blocking connect + select). */
static int connect_timeout(const char *host, const char *port,
                           int timeout_s)
{
    struct addrinfo hints, *res = NULL, *ai;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    if (getaddrinfo(host, port, &hints, &res) != 0)
        return -1;
    int fd = -1;
    for (ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd < 0)
            continue;
        int flags = fcntl(fd, F_GETFL, 0);
        if (flags >= 0)
            fcntl(fd, F_SETFL, flags | O_NONBLOCK);
        int rc = connect(fd, ai->ai_addr, ai->ai_addrlen);
        if (rc == 0)
            break;
        if (rc < 0 && errno != EINPROGRESS) {
            close(fd);
            fd = -1;
            continue;
        }
        fd_set wf;
        FD_ZERO(&wf);
        FD_SET(fd, &wf);
        struct timeval tv;
        tv.tv_sec = timeout_s;
        tv.tv_usec = 0;
        rc = select(fd + 1, NULL, &wf, NULL, &tv);
        if (rc <= 0) {
            close(fd);
            fd = -1;
            continue;
        }
        int so_err = 0;
        socklen_t slen = sizeof(so_err);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &slen) != 0 ||
            so_err != 0) {
            close(fd);
            fd = -1;
            continue;
        }
        break;
    }
    freeaddrinfo(res);
    if (fd < 0)
        return -1;
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0)
        fcntl(fd, F_SETFL, flags & ~O_NONBLOCK);
    if (set_timeouts(fd, timeout_s) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

/* Write all bytes (plain socket or TLS). Returns 0 on success. */
static int write_all_conn(SSL *ssl, int fd, const char *buf, size_t len)
{
    size_t off = 0;
    while (off < len) {
        ssize_t n = ssl ? SSL_write(ssl, buf + off, (int)(len - off))
                        : send(fd, buf + off, len - off, 0);
        if (n <= 0)
            return -1;
        off += (size_t)n;
    }
    return 0;
}

/* Read one chunk of bytes from the connection (plain socket or TLS).
 * Returns the byte count, 0 on EOF, -1 on error (EINTR retried, like
 * the old read_all_conn). A zero-length SSL_read is EOF; a negative
 * one is a transport error. */
static ssize_t read_conn_bytes(SSL *ssl, int fd, char *buf, size_t want)
{
    for (;;) {
        ssize_t n = ssl ? SSL_read(ssl, buf, (int)want)
                        : recv(fd, buf, want, 0);
        if (n < 0 && errno == EINTR)
            continue;
        return n;
    }
}

/* Case-insensitive substring search (for header names). */
static const char *strcasestr_local(const char *hay, const char *needle)
{
    size_t nlen = strlen(needle);
    for (const char *p = hay; *p; p++) {
        if (strncasecmp(p, needle, nlen) == 0)
            return p;
    }
    return NULL;
}

/* Incremental chunked decoder (P9b): the old decode_chunked worked
 * on a complete body, but a streamed response must be decoded as it
 * arrives. Feed raw body bytes in; each decoded byte-range is handed
 * to emit() at once. Returns 0 when more bytes are wanted, 1 when
 * the body is done (the zero-size chunk, or emit asked to stop),
 * -1 on malformed framing or when emit reports an error — never a
 * partial parse. A chunk-size line may carry extensions after ';';
 * the CRLF after a chunk may be a bare LF. The trailers after the
 * zero-size chunk are never read: the connection closes next. */
struct dechunker {
    int state; /* 0 = chunk-size line, 1 = chunk data, 2 = data CRLF */
    int done;  /* 1 when the terminal zero-size chunk was seen */
    char sizebuf[32];
    size_t size_len;
    size_t chunk_left;
    int crlf_left; /* CRLF bytes still to skip after a chunk */
};

static int dechunk_feed(struct dechunker *d, const char *buf, size_t len,
                        int (*emit)(const char *, size_t, void *),
                        void *emit_ctx)
{
    size_t pos = 0;
    while (pos < len) {
        if (d->state == 0) {
            /* Chunk-size line, one byte at a time until LF. */
            char c = buf[pos++];
            if (c == '\n') {
                d->sizebuf[d->size_len] = '\0';
                /* Strip a trailing CR and any chunk extensions. */
                char *semi = strchr(d->sizebuf, ';');
                if (semi)
                    *semi = '\0';
                size_t slen = strlen(d->sizebuf);
                if (slen > 0 && d->sizebuf[slen - 1] == '\r')
                    d->sizebuf[slen - 1] = '\0';
                char *endp = NULL;
                long chunk = strtol(d->sizebuf, &endp, 16);
                if (endp == d->sizebuf || chunk < 0)
                    return -1;
                d->size_len = 0;
                if (chunk == 0) {
                    d->done = 1;
                    return 1; /* end of body */
                }
                d->chunk_left = (size_t)chunk;
                d->state = 1;
            } else {
                if (d->size_len + 1 >= sizeof(d->sizebuf))
                    return -1;
                d->sizebuf[d->size_len++] = c;
            }
        } else if (d->state == 1) {
            size_t take = len - pos;
            if (take > d->chunk_left)
                take = d->chunk_left;
            int er = emit(buf + pos, take, emit_ctx);
            if (er != 0)
                return er;
            pos += take;
            d->chunk_left -= take;
            if (d->chunk_left == 0) {
                d->state = 2;
                d->crlf_left = 2;
            }
        } else {
            /* Skip the CRLF after the chunk (a bare LF is enough). */
            char c = buf[pos++];
            if (d->crlf_left == 2 && c == '\r') {
                d->crlf_left = 1;
            } else if (c == '\n') {
                d->crlf_left = 0;
                d->state = 0;
                d->size_len = 0;
            } else {
                return -1;
            }
        }
    }
    return 0;
}

/* A connection: the socket plus its TLS session, once the POST has
 * been sent. http_conn_close shuts TLS down cleanly (the old
 * http_post did the shutdown after the read). */
struct http_conn {
    int fd;
    SSL *ssl;
    SSL_CTX *ctx;
};

static void http_conn_close(struct http_conn *conn)
{
    if (conn->ssl) {
        SSL_shutdown(conn->ssl);
        SSL_free(conn->ssl);
        conn->ssl = NULL;
    }
    if (conn->ctx) {
        SSL_CTX_free(conn->ctx);
        conn->ctx = NULL;
    }
    if (conn->fd >= 0) {
        close(conn->fd);
        conn->fd = -1;
    }
}

/* Connect + TLS + send the POST. Returns 0 with conn filled in, -1
 * with resp->err set (conn untouched — nothing to free). This is
 * the old http_post's setup, unchanged: the URL parse, the
 * connect-with-timeout, the explicit CA bundle (see the comment
 * there — the image has no compiled-in default paths), and the
 * request itself. */
static int http_connect_and_send(const char *url, const char *body,
                                 const char *api_key, int timeout_s,
                                 struct http_conn *conn,
                                 struct http_resp *resp)
{
    int use_tls = 0;
    const char *p = NULL;
    if (strncmp(url, "https://", 8) == 0) {
        use_tls = 1;
        p = url + 8;
    } else if (strncmp(url, "http://", 7) == 0) {
        p = url + 7;
    } else {
        snprintf(resp->err, sizeof(resp->err),
                 "unsupported URL scheme (want http:// or https://)");
        return -1;
    }
    /* host[:port][/path] */
    const char *slash = strchr(p, '/');
    const char *host_end = slash ? slash : p + strlen(p);
    char host[256], port[16], path[1024];
    const char *colon = memchr(p, ':', (size_t)(host_end - p));
    if (colon) {
        size_t hlen = (size_t)(colon - p);
        if (hlen >= sizeof(host)) {
            snprintf(resp->err, sizeof(resp->err), "host too long");
            return -1;
        }
        memcpy(host, p, hlen);
        host[hlen] = '\0';
        size_t plen = (size_t)(host_end - colon - 1);
        if (plen >= sizeof(port)) {
            snprintf(resp->err, sizeof(resp->err), "port too long");
            return -1;
        }
        memcpy(port, colon + 1, plen);
        port[plen] = '\0';
    } else {
        size_t hlen = (size_t)(host_end - p);
        if (hlen >= sizeof(host)) {
            snprintf(resp->err, sizeof(resp->err), "host too long");
            return -1;
        }
        memcpy(host, p, hlen);
        host[hlen] = '\0';
        snprintf(port, sizeof(port), "%d", use_tls ? 443 : 80);
    }
    if (slash)
        snprintf(path, sizeof(path), "%s", slash);
    else
        snprintf(path, sizeof(path), "/");

    int fd = connect_timeout(host, port, timeout_s);
    if (fd < 0) {
        snprintf(resp->err, sizeof(resp->err),
                 "cannot connect to %.200s:%.10s", host, port);
        return -1;
    }
    SSL_CTX *ctx = NULL;
    SSL *ssl = NULL;
    if (use_tls) {
        ctx = SSL_CTX_new(TLS_client_method());
        if (!ctx) {
            snprintf(resp->err, sizeof(resp->err),
                     "cannot create TLS context");
            close(fd);
            return -1;
        }
        /* Verify the server's certificate against the system CA
         * bundle (/etc/ssl/certs/ca-certificates.crt, staged in the
         * image) — loaded EXPLICITLY, as the updater does: OpenSSL's
         * compiled-in default paths do not exist in the image, so
         * SSL_CTX_set_default_verify_paths found no CA and every
         * handshake failed ("TLS handshake failed" on-device,
         * 2026-11-27). SEVYN_AI_CA_BUNDLE overrides the bundle
         * path (tests). The backend sends its key as an x-goog-api-key header, so an
         * unverified connection would hand the key to whoever
         * answers. A verification failure aborts the handshake —
         * fail-closed, never an insecure transport. The loopback
         * mock in tests is plain HTTP, so this never applies there. */
        SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
        if (SSL_CTX_load_verify_locations(
                ctx, env_or("SEVYN_AI_CA_BUNDLE", DEFAULT_CA_BUNDLE),
                NULL) != 1) {
            snprintf(resp->err, sizeof(resp->err),
                     "cannot load CA bundle");
            SSL_CTX_free(ctx);
            close(fd);
            return -1;
        }
        ssl = SSL_new(ctx);
        if (!ssl) {
            snprintf(resp->err, sizeof(resp->err),
                     "cannot create TLS session");
            SSL_CTX_free(ctx);
            close(fd);
            return -1;
        }
        SSL_set_fd(ssl, fd);
        SSL_set_tlsext_host_name(ssl, host);
        if (SSL_connect(ssl) != 1) {
            snprintf(resp->err, sizeof(resp->err), "TLS handshake failed");
            SSL_free(ssl);
            SSL_CTX_free(ctx);
            close(fd);
            return -1;
        }
    }
    /* Request. */
    struct strbuf req;
    if (sb_init(&req) != 0) {
        snprintf(resp->err, sizeof(resp->err), "out of memory");
        goto fail;
    }
    sb_appendf(&req, "POST %s HTTP/1.1\r\n", path);
    sb_appendf(&req, "Host: %s\r\n", host);
    sb_append(&req, "Content-Type: application/json\r\n");
    sb_appendf(&req, "x-goog-api-key: %s\r\n", api_key);
    sb_appendf(&req, "Content-Length: %zu\r\n", strlen(body));
    sb_append(&req, "Connection: close\r\n\r\n");
    sb_append(&req, body);
    if (write_all_conn(ssl, fd, req.data, req.len) != 0) {
        sb_free(&req);
        snprintf(resp->err, sizeof(resp->err), "cannot send request");
        goto fail;
    }
    sb_free(&req);
    conn->fd = fd;
    conn->ssl = ssl;
    conn->ctx = ctx;
    return 0;

fail:
    if (ssl) {
        SSL_free(ssl);
        SSL_CTX_free(ctx);
    }
    close(fd);
    return -1;
}

/* Find the header/body split in buf[0..len): the blank line. Returns
 * 1 with *hdr_len = the header bytes and *body_off = the first body
 * byte, 0 when the split has not arrived yet. */
static int find_header_split(const char *buf, size_t len, size_t *hdr_len,
                             size_t *body_off)
{
    for (size_t i = 0; i + 3 < len; i++) {
        if (buf[i] == '\r' && buf[i + 1] == '\n' && buf[i + 2] == '\r' &&
            buf[i + 3] == '\n') {
            *hdr_len = i;
            *body_off = i + 4;
            return 1;
        }
    }
    for (size_t i = 0; i + 1 < len; i++) {
        if (buf[i] == '\n' && buf[i + 1] == '\n') {
            *hdr_len = i;
            *body_off = i + 2;
            return 1;
        }
    }
    return 0;
}

/* Header cap: far above any real response — the old read-to-EOF
 * tolerated headers up to the whole raw cap, but a header block
 * past this is malformed, not a body. */
#define HEADER_CAP 65536

/* Read the response headers: bytes arrive until the blank line, and
 * any bytes past it are kept as the start of the body (malloc'd,
 * the caller frees). Returns 0 with the status + chunked flag set,
 * -1 with resp->err set. */
static int http_read_headers(struct http_conn *conn, int *status_out,
                             int *chunked_out, char **prefix_out,
                             size_t *prefix_len_out,
                             struct http_resp *resp)
{
    size_t len = 0;
    char *raw = malloc(HEADER_CAP + 1);
    if (!raw) {
        snprintf(resp->err, sizeof(resp->err), "out of memory");
        return -1;
    }
    for (;;) {
        size_t hdr_len = 0, body_off = 0;
        if (find_header_split(raw, len, &hdr_len, &body_off)) {
            /* Status line. */
            int status = 0;
            char *tmp = malloc(hdr_len + 1);
            if (!tmp) {
                free(raw);
                snprintf(resp->err, sizeof(resp->err), "out of memory");
                return -1;
            }
            memcpy(tmp, raw, hdr_len);
            tmp[hdr_len] = '\0';
            if (sscanf(tmp, "HTTP/%*s %d", &status) != 1) {
                free(tmp);
                free(raw);
                snprintf(resp->err, sizeof(resp->err),
                         "malformed HTTP response");
                return -1;
            }
            *status_out = status;
            *chunked_out =
                strcasestr_local(tmp, "transfer-encoding: chunked") != NULL;
            free(tmp);
            size_t plen = len - body_off;
            char *prefix = malloc(plen + 1);
            if (!prefix) {
                free(raw);
                snprintf(resp->err, sizeof(resp->err), "out of memory");
                return -1;
            }
            memcpy(prefix, raw + body_off, plen);
            prefix[plen] = '\0';
            *prefix_out = prefix;
            *prefix_len_out = plen;
            free(raw);
            return 0;
        }
        if (len >= HEADER_CAP) {
            free(raw);
            snprintf(resp->err, sizeof(resp->err),
                     "malformed HTTP response (no header/body split)");
            return -1;
        }
        ssize_t n = read_conn_bytes(conn->ssl, conn->fd, raw + len,
                                    HEADER_CAP - len);
        if (n < 0) {
            free(raw);
            snprintf(resp->err, sizeof(resp->err),
                     "cannot read response (or response over the cap)");
            return -1;
        }
        if (n == 0) {
            free(raw);
            snprintf(resp->err, sizeof(resp->err),
                     "malformed HTTP response (no header/body split)");
            return -1;
        }
        len += (size_t)n;
    }
}

/* The body accumulator: every decoded body byte lands here (capped
 * at RESP_CAP, like the old whole-body read) and, when a streaming
 * callback is set, is also handed to it as it arrives. */
struct body_acc {
    char *buf;
    size_t len;
    int (*cb)(const char *bytes, size_t len, void *ctx);
    void *cb_ctx;
    int err;  /* 1 when the body passed RESP_CAP */
    int stop; /* 1 when the callback asked to stop early */
};

static int body_emit(const char *bytes, size_t len, void *ctx)
{
    struct body_acc *a = ctx;
    if (a->len + len > RESP_CAP) {
        a->err = 1;
        return -1;
    }
    memcpy(a->buf + a->len, bytes, len);
    a->len += len;
    if (a->cb) {
        int r = a->cb(bytes, len, a->cb_ctx);
        if (r != 0) {
            a->stop = 1;
            return 1;
        }
    }
    return 0;
}

/* Read the response: headers first, then the body, delivering each
 * decoded body byte-range to body_cb (NULL: accumulate only) as it
 * arrives. Returns 0 with resp filled in (check resp->status), -1
 * on a transport or framing error (resp->err says why). body_cb
 * returns 0 to keep reading, 1 to stop early with success (the
 * stream ended — [DONE] — and the trailing chunk + close carry
 * nothing more). The body stays capped at RESP_CAP either way. */
static int http_read_response(struct http_conn *conn,
                              int (*body_cb)(const char *, size_t, void *),
                              void *cb_ctx, struct http_resp *resp)
{
    int status = 0, chunked = 0;
    char *prefix = NULL;
    size_t prefix_len = 0;
    if (http_read_headers(conn, &status, &chunked, &prefix, &prefix_len,
                          resp) != 0)
        return -1;
    resp->status = status;
    char *body_buf = malloc(RESP_CAP + 1);
    if (!body_buf) {
        free(prefix);
        snprintf(resp->err, sizeof(resp->err), "out of memory");
        return -1;
    }
    struct body_acc acc = { .buf = body_buf, .len = 0, .cb = body_cb,
                            .cb_ctx = cb_ctx, .err = 0, .stop = 0 };
    struct dechunker dc;
    memset(&dc, 0, sizeof(dc));
    int rc = 0;
    int eof = 0;
    /* The bytes already read past the header split go through the
     * same path as the rest of the body. */
    if (prefix_len > 0) {
        int er;
        if (chunked)
            er = dechunk_feed(&dc, prefix, prefix_len, body_emit, &acc);
        else
            er = body_emit(prefix, prefix_len, &acc);
        if (er != 0)
            rc = er;
    }
    free(prefix);
    char buf[16384];
    while (rc == 0) {
        ssize_t n = read_conn_bytes(conn->ssl, conn->fd, buf, sizeof(buf));
        if (n < 0) {
            snprintf(resp->err, sizeof(resp->err),
                     "cannot read response (or response over the cap)");
            rc = -1;
            break;
        }
        if (n == 0) {
            eof = 1;
            break; /* EOF: the server closed the body */
        }
        int er;
        if (chunked)
            er = dechunk_feed(&dc, buf, (size_t)n, body_emit, &acc);
        else
            er = body_emit(buf, (size_t)n, &acc);
        if (er != 0) {
            rc = er;
            break;
        }
    }
    if (rc == 1) {
        /* Done: the zero-size chunk, or the callback asked to stop.
         * The rest of the response is framing. */
        rc = 0;
    }
    if (rc == 0 && eof && chunked && !dc.done) {
        /* The server closed a chunked body without its terminal
         * chunk: truncated, not complete. The old whole-body decode
         * refused this the same way. */
        free(body_buf);
        snprintf(resp->err, sizeof(resp->err),
                 "malformed chunked response");
        return -1;
    }
    if (rc != 0 || acc.err) {
        free(body_buf);
        if (acc.err)
            snprintf(resp->err, sizeof(resp->err),
                     "response body over the cap");
        else if (rc == -1 && resp->err[0] == '\0')
            snprintf(resp->err, sizeof(resp->err),
                     "malformed chunked response");
        return -1;
    }
    body_buf[acc.len] = '\0';
    resp->body = body_buf;
    resp->body_len = acc.len;
    return 0;
}


/* POST with a streaming body callback (P9b): each decoded body
 * byte-range reaches body_cb as it arrives, so an SSE response is
 * consumed while it flows. body_cb returns 0 to keep reading, 1 to
 * stop early with success. Otherwise identical to http_post — same
 * setup, same caps, same errors. */
static int http_post_stream(const char *url, const char *body,
                            const char *api_key, int timeout_s,
                            int (*body_cb)(const char *, size_t, void *),
                            void *cb_ctx, struct http_resp *resp)
{
    memset(resp, 0, sizeof(*resp));
    resp->status = -1;
    struct http_conn conn = { .fd = -1, .ssl = NULL, .ctx = NULL };
    if (http_connect_and_send(url, body, api_key, timeout_s, &conn,
                              resp) != 0)
        return -1;
    int rc = http_read_response(&conn, body_cb, cb_ctx, resp);
    http_conn_close(&conn);
    return rc;
}

/* ------------------------------------------------------------------ */
/* generateContent request (tools + contents)                         */
/* ------------------------------------------------------------------ */


/* Extract Google's own error message from a non-200 response body
 * ({"error":{"code":400,"message":"...","status":"..."}}) so the
 * ERR line names the cause instead of a bare HTTP status — the
 * 2026-12-11 GF65 failure was an opaque "HTTP 400" on every turn
 * because this body was discarded. The message is flattened to
 * one printable line and capped; the API key is never in it (it
 * travels in a header, and Google does not echo it). Returns a
 * malloc'd string, or NULL when the body carries no message. */
static char *gemini_error_detail(const char *body)
{
    if (!body || body[0] == '\0')
        return NULL;
    char err[128];
    jval_t *root = json_parse(body, err, sizeof(err));
    if (!root)
        return NULL;
    const jval_t *error = json_obj_get(root, "error");
    const char *message =
        error ? json_str(json_obj_get(error, "message")) : NULL;
    const char *status =
        error ? json_str(json_obj_get(error, "status")) : NULL;
    char *out = NULL;
    if (message && message[0] != '\0') {
        struct strbuf sb;
        if (sb_init(&sb) == 0) {
            int last_space = 1;
            for (const char *p = message; *p && sb.len < 300; p++) {
                unsigned char c = (unsigned char)*p;
                if (c < 0x20 || c == 0x7f) {
                    if (!last_space) {
                        sb_append(&sb, " ");
                        last_space = 1;
                    }
                    continue;
                }
                char one[2] = {(char)c, '\0'};
                sb_append(&sb, one);
                last_space = (c == ' ');
            }
            while (sb.len > 0 && sb.data[sb.len - 1] == ' ')
                sb.data[--sb.len] = '\0';
            if (status && status[0] != '\0' && sb.len > 0 &&
                sb.len < 280) {
                sb_append(&sb, " (");
                sb_append(&sb, status);
                sb_append(&sb, ")");
            }
            out = sb.len > 0 ? sb.data : NULL;
            if (!out)
                sb_free(&sb);
        }
    }
    json_free(root);
    return out;
}

/* The tools the model may call, Gemini functionDeclarations
 * format (no type/function wrapper — a declaration is just a name,
 * a description, and a parameters schema). READ is executed here
 * (the backend reads the file and feeds the content back); the rest
 * become action lines for the daemon. The base tools are offered in
 * every session; the god tools (TOOLS_GOD_JSON) are appended only
 * when god mode is on. The schemas are the same tools muse-ai
 * offers, in Gemini's shape — the agent loop never sees the
 * difference. */
static const char *TOOLS_BASE_JSON =
    "["
    "{\"name\":\"launch\","
    "\"description\":\"Launch an app by id.\","
    "\"parameters\":{\"type\":\"object\",\"properties\":"
    "{\"id\":{\"type\":\"string\",\"description\":\"The app id to launch.\"}},"
    "\"required\":[\"id\"]}},"
    "{\"name\":\"close\","
    "\"description\":\"Close a running app by id.\","
    "\"parameters\":{\"type\":\"object\",\"properties\":"
    "{\"id\":{\"type\":\"string\",\"description\":\"The app id to close.\"}},"
    "\"required\":[\"id\"]}},"
    "{\"name\":\"list\","
    "\"description\":\"List the running apps.\"},"
    "{\"name\":\"set\","
    "\"description\":\"Set a status key to a value.\","
    "\"parameters\":{\"type\":\"object\",\"properties\":"
    "{\"key\":{\"type\":\"string\"},\"value\":{\"type\":\"string\"}},"
    "\"required\":[\"key\",\"value\"]}},"
    "{\"name\":\"read\","
    "\"description\":\"Read a device file (settings, logs, app registry). "
    "Returns the file content. Only /data/ and /var/lib/sevyn/ are "
    "readable; each read is capped at 64 KiB.\","
    "\"parameters\":{\"type\":\"object\",\"properties\":"
    "{\"path\":{\"type\":\"string\",\"description\":\"Absolute path to read.\"}},"
    "\"required\":[\"path\"]}},"
    "{\"name\":\"exec\","
    "\"description\":\"Run sevyn CLI verbs (e.g. \\\"update status\\\", "
    "\\\"app apply <src-dir>\\\", \\\"shell component apply <dir>\\\" "
    "for a custom dock/top-bar/launcher, \\\"flash auto-status\\\" "
    "to check a connected phone in Samsung Download Mode). "
    "Never a shell command; only sevyn verbs.\","
    "\"parameters\":{\"type\":\"object\",\"properties\":"
    "{\"args\":{\"type\":\"string\",\"description\":\"The sevyn CLI arguments, e.g. \\\"update status\\\".\"}},"
    "\"required\":[\"args\"]}},"
    "{\"name\":\"write\","
    "\"description\":\"Replace a file's content. Only /data/ and "
    "/var/lib/sevyn/ are writable; the previous copy is kept as "
    "<path>.sevyn-bak. The existing file must be 64 KiB or smaller, "
    "and each chunk must fit one action line (about 1900 bytes); "
    "use append:true chunks for longer files. "
    "When building an app in god mode, new files under "
    "/data/ai/apps/<id>/ are allowed; everywhere else write replaces "
    "an existing file.\","
    "\"parameters\":{\"type\":\"object\",\"properties\":"
    "{\"path\":{\"type\":\"string\",\"description\":\"Absolute path to write.\"},"
    "\"content\":{\"type\":\"string\",\"description\":\"The new file content (one chunk, about 1900 bytes max).\"},"
    "\"append\":{\"type\":\"boolean\",\"description\":\"True to append this chunk to the file instead of replacing it. For a file longer than one chunk: first write replaces, then write each next chunk with append true.\"}},"
    "\"required\":[\"path\",\"content\"]}},"
    "{\"name\":\"update\","
    "\"description\":\"Check for a system update (\\\"check\\\"), or "
    "apply one (\\\"apply\\\" — the device reboots when it lands). "
    "Apply is god-mode-only; under the standard grant it is refused.\","
    "\"parameters\":{\"type\":\"object\",\"properties\":"
    "{\"action\":{\"type\":\"string\",\"description\":\"\\\"check\\\" or \\\"apply\\\" (default \\\"check\\\").\"}}"
    "}}";

/* God-mode-only tools (P2): offered to the model only when god mode
 * is on — a standard session never sees them, so the model cannot
 * even propose them. The daemon still grant-checks every action
 * line, so a hallucinated call is denied there too (defense in
 * depth). Comma-leading fragment: build_request appends it after
 * the base tools, then closes the array. */
static const char *TOOLS_GOD_JSON =
    ",{\"name\":\"install\","
    "\"description\":\"Install a .sevyn app bundle from a file path. "
    "God-mode-only. The bundle must be a valid .sevyn bundle; a "
    "bundle that would replace or become a system app still needs "
    "its signature.\","
    "\"parameters\":{\"type\":\"object\",\"properties\":"
    "{\"path\":{\"type\":\"string\",\"description\":\"Absolute path to the .sevyn bundle.\"}},"
    "\"required\":[\"path\"]}},"
    "{\"name\":\"uninstall\","
    "\"description\":\"Uninstall an app by id. God-mode-only. The "
    "shell and terminal apps can never be uninstalled.\","
    "\"parameters\":{\"type\":\"object\",\"properties\":"
    "{\"id\":{\"type\":\"string\",\"description\":\"The app id to uninstall.\"}},"
    "\"required\":[\"id\"]}},"
    "{\"name\":\"reboot\","
    "\"description\":\"Reboot the device. God-mode-only. The device "
    "goes down right after — only call it when the user asked for a "
    "reboot.\"}";

/* A list of JSON message objects (each a full {"role":...} object). */
struct msg_list {
    char **items;
    size_t len;
    size_t cap;
};

static int msg_push(struct msg_list *ml, char *json)
{
    if (ml->len >= ml->cap) {
        size_t ncap = ml->cap ? ml->cap * 2 : 8;
        char **ni = realloc(ml->items, ncap * sizeof(char *));
        if (!ni)
            return -1;
        ml->items = ni;
        ml->cap = ncap;
    }
    ml->items[ml->len++] = json;
    return 0;
}

static void msg_free_all(struct msg_list *ml)
{
    for (size_t i = 0; i < ml->len; i++)
        free(ml->items[i]);
    free(ml->items);
    ml->items = NULL;
    ml->len = ml->cap = 0;
}

/* A list of action lines to emit at the end. */
struct action_list {
    char **items;
    size_t len;
    size_t cap;
};

static int act_push(struct action_list *al, char *line)
{
    if (al->len >= MAX_ACTIONS)
        return -1;
    if (al->len >= al->cap) {
        size_t ncap = al->cap ? al->cap * 2 : 8;
        char **ni = realloc(al->items, ncap * sizeof(char *));
        if (!ni)
            return -1;
        al->items = ni;
        al->cap = ncap;
    }
    al->items[al->len++] = line;
    return 0;
}

static void act_free_all(struct action_list *al)
{
    for (size_t i = 0; i < al->len; i++)
        free(al->items[i]);
    free(al->items);
    al->items = NULL;
    al->len = al->cap = 0;
}

/* One translated contents entry: its role plus its parts array
 * JSON (e.g. "[{\"text\":\"...\"}]"). Consecutive entries with the
 * same role merge into one, so the request never carries two
 * function contents (or two user contents) in a row — the API
 * wants alternating roles, and one round can produce several tool
 * results in a row. */
struct content_entry {
    char *role;
    char *parts; /* the "[...]" JSON, owned */
};

struct content_list {
    struct content_entry *items;
    size_t len;
    size_t cap;
};

/* Append a parts array to the list, merging into the previous
 * entry when the role matches. Takes ownership of parts on every
 * path (the caller must not touch it after the call). An entry
 * with no parts carries nothing and is dropped. */
static int contents_push(struct content_list *cl, const char *role,
                         char *parts)
{
    if (!parts || strcmp(parts, "[]") == 0) {
        free(parts);
        return 0;
    }
    if (cl->len > 0 && strcmp(cl->items[cl->len - 1].role, role) == 0) {
        /* Merge: strip the previous trailing ']' and this array's
         * brackets, join with a comma. Both arrays are non-empty
         * here, so the surgery is safe. */
        char *prev = cl->items[cl->len - 1].parts;
        size_t plen = strlen(prev);
        size_t nlen = strlen(parts);
        struct strbuf sb;
        if (sb_init(&sb) != 0) {
            free(parts);
            return -1;
        }
        prev[plen - 1] = '\0';
        sb_append(&sb, prev);
        sb_append(&sb, ",");
        parts[nlen - 1] = '\0';
        sb_append(&sb, parts + 1);
        sb_append(&sb, "]");
        free(parts);
        free(prev);
        cl->items[cl->len - 1].parts = sb.data;
        return 0;
    }
    if (cl->len >= cl->cap) {
        size_t ncap = cl->cap ? cl->cap * 2 : 8;
        struct content_entry *ni =
            realloc(cl->items, ncap * sizeof(*ni));
        if (!ni) {
            free(parts);
            return -1;
        }
        cl->items = ni;
        cl->cap = ncap;
    }
    cl->items[cl->len].role = strdup(role);
    cl->items[cl->len].parts = parts;
    if (!cl->items[cl->len].role) {
        free(parts);
        return -1;
    }
    cl->len++;
    return 0;
}

/* A call id -> tool name pair, recovered from the assistant
 * message that made the call, so a tool result can name its
 * functionResponse. Gemini returns no call ids; the ids here are
 * the synthesised call_0, call_1, ... parse_tool_calls made. */
struct call_name {
    char *id;
    char *name;
};

/* Build the generateContent request body from the message list.
 *
 * The agent loop keeps the conversation in the Chat Completions
 * shape (the same shape muse-ai keeps — system / user /
 * assistant-with-tool_calls / tool messages, one JSON object per
 * message). This function translates it to Gemini's shape: system
 * messages become the systemInstruction, user messages become user
 * contents, assistant messages become model contents (their tool
 * calls become functionCall parts), and tool messages become
 * user contents (functionResponse parts — Gemini only accepts
 * roles user/model; a "function" role is HTTP 400. The call's name is
 * recovered from the assistant message that made it, by call id).
 * A message that does not parse is skipped — the loop only ever
 * appends messages it built itself, so a skip is an internal
 * error, never user input. Returns NULL on out-of-memory. The
 * model is in the URL, not the body. */
static char *build_request(const char *model, struct msg_list *ml)
{
    (void)model;
    struct content_list cl;
    memset(&cl, 0, sizeof(cl));
    struct strbuf sys;
    if (sb_init(&sys) != 0)
        return NULL;
    struct call_name names[256];
    size_t n_names = 0;
    memset(names, 0, sizeof(names));
    char *out = NULL;

    for (size_t i = 0; i < ml->len; i++) {
        char err[256];
        jval_t *root = json_parse(ml->items[i], err, sizeof(err));
        if (!root)
            continue;
        const char *role = json_str(json_obj_get(root, "role"));
        if (!role) {
            json_free(root);
            continue;
        }
        if (strcmp(role, "system") == 0) {
            const char *text = json_str(json_obj_get(root, "content"));
            if (text && text[0] != '\0') {
                if (sys.len > 0)
                    sb_append(&sys, "\n\n");
                sb_append(&sys, text);
            }
            json_free(root);
            continue;
        }
        struct strbuf parts;
        if (sb_init(&parts) != 0) {
            json_free(root);
            goto fail;
        }
        sb_append(&parts, "[");
        int first = 1;
        const char *new_role = NULL;
        if (strcmp(role, "user") == 0) {
            const char *text = json_str(json_obj_get(root, "content"));
            if (text) {
                char *e = json_escape(text);
                if (!e) {
                    sb_free(&parts);
                    json_free(root);
                    goto fail;
                }
                sb_append(&parts, "{\"text\":\"");
                sb_append(&parts, e);
                sb_append(&parts, "\"}");
                free(e);
                first = 0;
            }
            new_role = "user";
        } else if (strcmp(role, "assistant") == 0) {
            const char *text = json_str(json_obj_get(root, "content"));
            if (text && text[0] != '\0') {
                char *e = json_escape(text);
                if (!e) {
                    sb_free(&parts);
                    json_free(root);
                    goto fail;
                }
                sb_append(&parts, "{\"text\":\"");
                sb_append(&parts, e);
                sb_append(&parts, "\"}");
                free(e);
                first = 0;
            }
            const jval_t *calls = json_obj_get(root, "tool_calls");
            size_t emitted_calls = 0;
            if (calls && calls->type == J_ARR) {
                for (size_t k = 0; k < json_arr_len(calls); k++) {
                    const jval_t *c = json_arr_get(calls, k);
                    const jval_t *fn = json_obj_get(c, "function");
                    const char *id =
                        json_str(json_obj_get(c, "id"));
                    const char *name =
                        fn ? json_str(json_obj_get(fn, "name")) : NULL;
                    const char *args =
                        fn ? json_str(json_obj_get(fn, "arguments"))
                           : NULL;
                    const char *sig = json_str(
                        json_obj_get(c, "thought_signature"));
                    if (!name)
                        continue;
                    if (id && n_names < 256) {
                        names[n_names].id = strdup(id);
                        names[n_names].name = strdup(name);
                        if (names[n_names].id &&
                            names[n_names].name)
                            n_names++;
                        else {
                            free(names[n_names].id);
                            free(names[n_names].name);
                            names[n_names].id = NULL;
                            names[n_names].name = NULL;
                        }
                    }
                    if (!first)
                        sb_append(&parts, ",");
                    first = 0;
                    char *ne = json_escape(name);
                    sb_append(&parts, "{\"functionCall\":{\"name\":\"");
                    sb_append(&parts, ne ? ne : "");
                    free(ne);
                    sb_append(&parts, "\",\"args\":");
                    sb_append(&parts,
                              (args && args[0] != '\0') ? args : "{}");
                    sb_append(&parts, "}");
                    /* Gemini 3: echo the part-level
                     * thoughtSignature exactly as returned.
                     * Parallel calls: only the first part
                     * carries one, so later unsigned calls get
                     * none. A first call with no preserved
                     * signature gets the documented dummy —
                     * literal string in REST JSON, never
                     * base64 (the API rejects the encoded
                     * form). */
                    if (sig && sig[0] != '\0') {
                        char *se = json_escape(sig);
                        sb_append(&parts,
                                  ",\"thoughtSignature\":\"");
                        sb_append(&parts, se ? se : "");
                        sb_append(&parts, "\"");
                        free(se);
                    } else if (emitted_calls == 0) {
                        sb_append(&parts, ",\"thoughtSignature\":\""
                                  "skip_thought_signature_validator\"");
                    }
                    sb_append(&parts, "}");
                    emitted_calls++;
                }
            }
            new_role = "model";
        } else if (strcmp(role, "tool") == 0) {
            const char *call_id =
                json_str(json_obj_get(root, "tool_call_id"));
            const char *text = json_str(json_obj_get(root, "content"));
            const char *name = "";
            if (call_id) {
                for (size_t k = 0; k < n_names; k++) {
                    if (names[k].id &&
                        strcmp(names[k].id, call_id) == 0) {
                        name = names[k].name;
                        break;
                    }
                }
            }
            char *ne = json_escape(name);
            char *te = text ? json_escape(text) : NULL;
            sb_append(&parts, "{\"functionResponse\":{\"name\":\"");
            sb_append(&parts, ne ? ne : "");
            free(ne);
            sb_append(&parts, "\",\"response\":{\"content\":\"");
            sb_append(&parts, te ? te : "");
            free(te);
            sb_append(&parts, "\"}}}");
            first = 0;
            new_role = "user"; /* Gemini: functionResponse rides role user */
        } else {
            sb_free(&parts);
            json_free(root);
            continue;
        }
        sb_append(&parts, "]");
        json_free(root);
        if (new_role) {
            /* contents_push takes ownership of parts.data on
             * every path — the caller must not free it after. */
            if (contents_push(&cl, new_role, parts.data) != 0)
                goto fail;
        } else {
            sb_free(&parts);
        }
    }
    {
        struct strbuf sb;
        if (sb_init(&sb) != 0)
            goto fail;
        sb_append(&sb, "{\"contents\":[");
        for (size_t i = 0; i < cl.len; i++) {
            if (i > 0)
                sb_append(&sb, ",");
            sb_append(&sb, "{\"role\":\"");
            sb_append(&sb, cl.items[i].role);
            sb_append(&sb, "\",\"parts\":");
            sb_append(&sb, cl.items[i].parts);
            sb_append(&sb, "}");
        }
        sb_append(&sb, "]");
        if (sys.len > 0) {
            char *e = json_escape(sys.data);
            if (!e) {
                sb_free(&sb);
                goto fail;
            }
            sb_append(&sb, ",\"systemInstruction\":{\"parts\":[{\"text\":\"");
            sb_append(&sb, e);
            sb_append(&sb, "\"}]}");
            free(e);
        }
        sb_append(&sb, ",\"tools\":[{\"functionDeclarations\":");
        sb_append(&sb, TOOLS_BASE_JSON);
        if (g_god_mode)
            sb_append(&sb, TOOLS_GOD_JSON);
        sb_append(&sb, "]}]}");
        out = sb.data;
    }
fail:
    for (size_t i = 0; i < cl.len; i++) {
        free(cl.items[i].role);
        free(cl.items[i].parts);
    }
    free(cl.items);
    for (size_t i = 0; i < n_names; i++) {
        free(names[i].id);
        free(names[i].name);
    }
    sb_free(&sys);
    return out;
}

/* ------------------------------------------------------------------ */
/* response parsing                                                    */
/* ------------------------------------------------------------------ */

struct tool_call {
    char *id;
    char *name;
    char *args_json;
    char *thought_signature; /* part-level, may be NULL */
};

struct tool_calls {
    struct tool_call *items;
    size_t len;
};

static void tool_calls_free(struct tool_calls *tc)
{
    for (size_t i = 0; i < tc->len; i++) {
        free(tc->items[i].id);
        free(tc->items[i].name);
        free(tc->items[i].args_json);
        free(tc->items[i].thought_signature);
    }
    free(tc->items);
    tc->items = NULL;
    tc->len = 0;
}

/* Serialise a parsed JSON value back to JSON text (for a Gemini
 * functionCall's args object, which arrives parsed and must go
 * back into the arguments string args_field reads). The M3 parser
 * has no serialiser, so this is a small recursive writer: numbers
 * re-emit verbatim from numraw, strings through json_escape. */
static int jval_write(struct strbuf *sb, const jval_t *v)
{
    if (!v)
        return sb_append(sb, "null");
    switch (v->type) {
    case J_NULL:
        return sb_append(sb, "null");
    case J_BOOL:
        return sb_append(sb, v->boolean ? "true" : "false");
    case J_NUM:
        return sb_append(sb, v->numraw ? v->numraw : "0");
    case J_STR: {
        char *e = json_escape(v->string ? v->string : "");
        if (!e)
            return -1;
        int rc = sb_append(sb, "\"");
        if (rc == 0)
            rc = sb_append(sb, e);
        if (rc == 0)
            rc = sb_append(sb, "\"");
        free(e);
        return rc;
    }
    case J_ARR: {
        if (sb_append(sb, "[") != 0)
            return -1;
        for (size_t i = 0; i < v->len; i++) {
            if (i > 0 && sb_append(sb, ",") != 0)
                return -1;
            if (jval_write(sb, v->items[i]) != 0)
                return -1;
        }
        return sb_append(sb, "]");
    }
    case J_OBJ: {
        if (sb_append(sb, "{") != 0)
            return -1;
        for (size_t i = 0; i < v->len; i++) {
            if (i > 0 && sb_append(sb, ",") != 0)
                return -1;
            char *e = json_escape(v->keys[i] ? v->keys[i] : "");
            if (!e)
                return -1;
            int rc = sb_append(sb, "\"");
            if (rc == 0)
                rc = sb_append(sb, e);
            if (rc == 0)
                rc = sb_append(sb, "\":");
            free(e);
            if (rc != 0)
                return -1;
            if (jval_write(sb, v->items[i]) != 0)
                return -1;
        }
        return sb_append(sb, "}");
    }
    }
    return -1;
}

static char *jval_to_json(const jval_t *v)
{
    struct strbuf sb;
    if (sb_init(&sb) != 0)
        return NULL;
    if (jval_write(&sb, v) != 0) {
        sb_free(&sb);
        return NULL;
    }
    return sb.data;
}

/* The parts of the first candidate's content, or NULL when the
 * response has no usable candidate. The returned pointer is
 * borrowed from root — the caller frees root, not the parts. */
static const jval_t *gemini_first_parts(const jval_t *root)
{
    const jval_t *cands = json_obj_get(root, "candidates");
    if (!cands || cands->type != J_ARR || json_arr_len(cands) < 1)
        return NULL;
    const jval_t *content =
        json_obj_get(json_arr_get(cands, 0), "content");
    if (!content || content->type != J_OBJ)
        return NULL;
    const jval_t *parts = json_obj_get(content, "parts");
    if (!parts || parts->type != J_ARR)
        return NULL;
    return parts;
}

/* Extract the functionCall parts from a generateContent response
 * body (candidates[0].content.parts). Returns 0 on success
 * (tc->len may be 0 when the model made no tool calls), -1 when
 * the response is malformed — fail-closed. Gemini returns no call
 * ids: each call is numbered call_0, call_1, ... in part order,
 * and the tool-result messages carry those ids back. The args
 * object is serialised back to a JSON string, so args_field reads
 * it the same way it reads an OpenAI arguments string. */
static int parse_tool_calls(const char *body, struct tool_calls *tc)
{
    memset(tc, 0, sizeof(*tc));
    char err[256];
    jval_t *root = json_parse(body, err, sizeof(err));
    if (!root)
        return -1;
    const jval_t *parts = gemini_first_parts(root);
    if (!parts) {
        json_free(root);
        return -1;
    }
    size_t n = json_arr_len(parts);
    tc->items = calloc(n ? n : 1, sizeof(struct tool_call));
    if (!tc->items) {
        json_free(root);
        return -1;
    }
    for (size_t i = 0; i < n; i++) {
        const jval_t *part = json_arr_get(parts, i);
        if (!part || part->type != J_OBJ)
            continue;
        const jval_t *fc = json_obj_get(part, "functionCall");
        if (!fc || fc->type != J_OBJ)
            continue;
        const char *name = json_str(json_obj_get(fc, "name"));
        if (!name)
            continue;
        const jval_t *args_obj = json_obj_get(fc, "args");
        char *args = args_obj ? jval_to_json(args_obj) : strdup("{}");
        if (!args) {
            tool_calls_free(tc);
            json_free(root);
            return -1;
        }
        char idbuf[32];
        snprintf(idbuf, sizeof(idbuf), "call_%zu", tc->len);
        tc->items[tc->len].id = strdup(idbuf);
        tc->items[tc->len].name = strdup(name);
        tc->items[tc->len].args_json = args;
        const char *sig =
            json_str(json_obj_get(part, "thoughtSignature"));
        tc->items[tc->len].thought_signature =
            (sig && sig[0] != '\0') ? strdup(sig) : NULL;
        if (!tc->items[tc->len].id || !tc->items[tc->len].name) {
            tool_calls_free(tc);
            json_free(root);
            return -1;
        }
        tc->len++;
    }
    json_free(root);
    return 0;
}

/* Extract the model's prose from a generateContent response body:
 * the text parts of candidates[0].content.parts, concatenated.
 * Returns a strdup'd string, or NULL when there is no text. The
 * caller frees it. A round with no tool calls is the model's final
 * answer: this is the TEXT the daemon carries back (phase 3, B1)
 * instead of freeing the body with it. */
static char *parse_message_content(const char *body)
{
    char err[256];
    jval_t *root = json_parse(body, err, sizeof(err));
    if (!root)
        return NULL;
    const jval_t *parts = gemini_first_parts(root);
    if (!parts) {
        json_free(root);
        return NULL;
    }
    struct strbuf sb;
    if (sb_init(&sb) != 0) {
        json_free(root);
        return NULL;
    }
    for (size_t i = 0; i < json_arr_len(parts); i++) {
        const jval_t *part = json_arr_get(parts, i);
        if (!part || part->type != J_OBJ)
            continue;
        const char *text = json_str(json_obj_get(part, "text"));
        if (text)
            sb_append(&sb, text);
    }
    json_free(root);
    if (sb.len == 0) {
        sb_free(&sb);
        return NULL;
    }
    return sb.data;
}

/* Get one string field from a tool-call arguments JSON object.
 * Returns malloc'd value or NULL. */
static char *args_field(const char *args_json, const char *key)
{
    char err[256];
    jval_t *root = json_parse(args_json, err, sizeof(err));
    if (!root)
        return NULL;
    const char *v = json_str(json_obj_get(root, key));
    char *out = v ? strdup(v) : NULL;
    json_free(root);
    return out;
}

static int args_bool(const char *args_json, const char *key)
{
    char err[256];
    jval_t *root = json_parse(args_json, err, sizeof(err));
    if (!root)
        return 0;
    int v = json_bool(json_obj_get(root, key), 0);
    json_free(root);
    return v;
}

/* Rebuild the assistant message (with its tool calls) for the
 * conversation, so the model sees its own calls before the tool
 * results. */
static char *assistant_msg_json(struct tool_calls *tc)
{
    struct strbuf sb;
    if (sb_init(&sb) != 0)
        return NULL;
    sb_append(&sb, "{\"role\":\"assistant\",\"content\":null,\"tool_calls\":[");
    for (size_t i = 0; i < tc->len; i++) {
        if (i > 0)
            sb_append(&sb, ",");
        sb_append(&sb, "{\"id\":\"");
        sb_append_esc(&sb, tc->items[i].id);
        sb_append(&sb, "\",\"type\":\"function\",\"function\":{\"name\":\"");
        sb_append_esc(&sb, tc->items[i].name);
        sb_append(&sb, "\",\"arguments\":\"");
        sb_append_esc(&sb, tc->items[i].args_json);
        sb_append(&sb, "\"}");
        if (tc->items[i].thought_signature) {
            sb_append(&sb, ",\"thought_signature\":\"");
            sb_append_esc(&sb, tc->items[i].thought_signature);
            sb_append(&sb, "\"");
        }
        sb_append(&sb, "}");
    }
    sb_append(&sb, "]}");
    return sb.data;
}

/* Build a tool-result message for the conversation. */
static char *tool_msg_json(const char *call_id, const char *content)
{
    struct strbuf sb;
    if (sb_init(&sb) != 0)
        return NULL;
    sb_append(&sb, "{\"role\":\"tool\",\"tool_call_id\":\"");
    sb_append_esc(&sb, call_id);
    sb_append(&sb, "\",\"content\":\"");
    sb_append_esc(&sb, content);
    sb_append(&sb, "\"}");
    return sb.data;
}

/* Build a plain history message for the conversation (phase 3, B1):
 * a stored turn, user or assistant, with its prose. Unlike
 * assistant_msg_json() (tool calls, content null), history turns
 * carry their text — the model sees what was actually said. */
static char *history_msg_json(const char *role, const char *content)
{
    struct strbuf sb;
    if (sb_init(&sb) != 0)
        return NULL;
    sb_append(&sb, "{\"role\":\"");
    sb_append_esc(&sb, role);
    sb_append(&sb, "\",\"content\":\"");
    sb_append_esc(&sb, content);
    sb_append(&sb, "\"}");
    return sb.data;
}

/* ------------------------------------------------------------------ */
/* Streaming (P9b): SSE feed + reconstruction                         */
/* ------------------------------------------------------------------ */

/* One PART line never passes this many bytes: the daemon's line
 * buffer and the CLI's are both far larger, but a single huge PART
 * would still be a valid line — this bound keeps the protocol
 * readable and the daemon's per-line deadline cheap. */
#define PART_LINE_CAP 2048

/* One streamed tool call: the fragments of one delta.tool_calls
 * entry, keyed by its index. The first chunk carries id +
 * function.name; later chunks carry only further
 * function.arguments bytes, concatenated here. */
struct stream_tool_call {
    int index;
    char *id;   /* NULL until a chunk carries it */
    char *name; /* NULL until a chunk carries it */
    char *args; /* concatenated arguments fragments */
    size_t args_len, args_cap;
    char *thought_signature; /* part-level, may be NULL */
};

struct stream_state {
    /* Line reassembly: SSE events arrive split across TCP reads. */
    char *line;
    size_t line_len, line_cap;
    int line_over; /* 1 when the current line overflowed and is dropped */
    /* The model's prose so far (the raw content bytes — the JSON
     * parser already unescaped them), rebuilt into the message JSON
     * at the end so the existing parsers run unchanged. */
    char *content;
    size_t content_len, content_cap;
    struct stream_tool_call *calls;
    size_t n_calls, cap_calls;
    int saw_sse; /* any data: line seen — the server is streaming */
    int done;    /* data: [DONE] seen */
    /* PART emission: escaped bytes sent so far. Once the streamed
     * text would pass TEXT_CAP the final TEXT caps it anyway, so
     * PARTs stop — the sidebar's final replace heals the cut. */
    size_t streamed_esc;
    int over_cap;
};

static void stream_free(struct stream_state *st)
{
    free(st->line);
    free(st->content);
    for (size_t i = 0; i < st->n_calls; i++) {
        free(st->calls[i].id);
        free(st->calls[i].name);
        free(st->calls[i].args);
        free(st->calls[i].thought_signature);
    }
    free(st->calls);
    memset(st, 0, sizeof(*st));
}

static int stream_acc_bytes(char **dst, size_t *len, size_t *cap,
                            const char *bytes, size_t n)
{
    if (*len + n + 1 > *cap) {
        size_t ncap = *cap ? *cap * 2 : 4096;
        while (ncap < *len + n + 1)
            ncap *= 2;
        char *nb = realloc(*dst, ncap);
        if (!nb)
            return -1;
        *dst = nb;
        *cap = ncap;
    }
    memcpy(*dst + *len, bytes, n);
    *len += n;
    (*dst)[*len] = '\0';
    return 0;
}

/* Emit one content delta as PART lines, right now (flushed). The
 * text is escaped the same way TEXT is, so the daemon and the
 * sidebar unescape it with the same code. A delta is split into
 * PART_LINE_CAP-byte pieces; a cut never splits an escape pair or
 * a UTF-8 sequence, and never passes TEXT_CAP total — the final
 * TEXT is capped there, so anything past it is cut there anyway.
 * A lone byte that cannot stand alone (a backslash at the cap
 * edge) is dropped; the final TEXT replaces the streamed text, so
 * the display heals. */
static void stream_emit_part(struct stream_state *st, const char *text)
{
    if (st->over_cap)
        return;
    char *esc = escape_write_content(text);
    if (!esc)
        return;
    size_t n = strlen(esc);
    size_t off = 0;
    while (off < n) {
        if (st->streamed_esc >= TEXT_CAP) {
            st->over_cap = 1;
            break;
        }
        size_t room = TEXT_CAP - st->streamed_esc;
        size_t take = n - off;
        if (take > PART_LINE_CAP)
            take = PART_LINE_CAP;
        if (take > room)
            take = room;
        /* Back off a cut inside an escape pair or a UTF-8
         * sequence: the byte after the cut must not be a UTF-8
         * continuation byte, and the byte before it must not be a
         * backslash starting an escape whose partner is cut off. */
        while (take > 0) {
            unsigned char next =
                off + take < n ? (unsigned char)esc[off + take] : 0;
            int splits_utf8 = next >= 0x80 && next <= 0xBF;
            int splits_escape = 0;
            if (esc[off + take - 1] == '\\') {
                size_t bs = 0;
                while (take > bs && esc[off + take - 1 - bs] == '\\')
                    bs++;
                splits_escape = (bs % 2 == 1);
            }
            if (!splits_utf8 && !splits_escape)
                break;
            take--;
        }
        if (take == 0)
            break;
        printf("PART %.*s\n", (int)take, esc + off);
        fflush(stdout);
        st->streamed_esc += take;
        off += take;
    }
    free(esc);
}

/* Accumulate one functionCall part into its own slot, in arrival
 * order. The REST stream carries each call's args as one complete
 * JSON object, never as string fragments, so there is nothing to
 * concatenate — the slot keeps the serialised args object. The
 * call id is synthesised (call_0, call_1, ...) — Gemini returns
 * none — and matches the ids parse_tool_calls makes, so the
 * tool-result messages line up either way. */
static void stream_acc_tool_call(struct stream_state *st, const jval_t *part)
{
    const jval_t *fc = json_obj_get(part, "functionCall");
    if (!fc || fc->type != J_OBJ)
        return;
    const char *name = json_str(json_obj_get(fc, "name"));
    if (!name)
        return;
    if (st->n_calls >= st->cap_calls) {
        size_t ncap = st->cap_calls ? st->cap_calls * 2 : 4;
        struct stream_tool_call *nc =
            realloc(st->calls, ncap * sizeof(*nc));
        if (!nc)
            return;
        st->calls = nc;
        st->cap_calls = ncap;
    }
    struct stream_tool_call *slot = &st->calls[st->n_calls++];
    memset(slot, 0, sizeof(*slot));
    slot->index = (int)(st->n_calls - 1);
    char idbuf[32];
    snprintf(idbuf, sizeof(idbuf), "call_%zu", st->n_calls - 1);
    slot->id = strdup(idbuf);
    slot->name = strdup(name);
    const char *sig =
        json_str(json_obj_get(part, "thoughtSignature"));
    slot->thought_signature =
        (sig && sig[0] != '\0') ? strdup(sig) : NULL;
    const jval_t *args = json_obj_get(fc, "args");
    if (args) {
        char *s = jval_to_json(args);
        if (s) {
            slot->args = s;
            slot->args_len = strlen(s);
            slot->args_cap = slot->args_len + 1;
        }
    }
}

/* One complete SSE line. Anything but a data: line is a comment or
 * a keep-alive — nothing to do. A malformed data: payload is
 * skipped, never fatal: the turn continues on the next event, and
 * the final parse fails closed if nothing usable arrived. Each
 * event carries a GenerateContentResponse: the text parts stream
 * the prose (PART lines as they arrive), the functionCall parts
 * accumulate into their slots. */
static void stream_feed_line(struct stream_state *st, const char *line)
{
    if (strncmp(line, "data:", 5) != 0)
        return;
    const char *payload = line + 5;
    if (*payload == ' ')
        payload++;
    if (strcmp(payload, "[DONE]") == 0) {
        st->done = 1;
        return;
    }
    st->saw_sse = 1;
    char err[256];
    jval_t *root = json_parse(payload, err, sizeof(err));
    if (!root)
        return;
    const jval_t *parts = gemini_first_parts(root);
    if (parts) {
        for (size_t i = 0; i < json_arr_len(parts); i++) {
            const jval_t *part = json_arr_get(parts, i);
            if (!part || part->type != J_OBJ)
                continue;
            const char *content = json_str(json_obj_get(part, "text"));
            if (content && content[0] != '\0') {
                stream_acc_bytes(&st->content, &st->content_len,
                                 &st->content_cap, content,
                                 strlen(content));
                stream_emit_part(st, content);
            }
            if (json_obj_get(part, "functionCall"))
                stream_acc_tool_call(st, part);
        }
    }
    json_free(root);
}

/* Feed raw body bytes to the SSE parser. Returns 0 to keep reading,
 * 1 to stop early with success (the [DONE] event arrived — the rest
 * is framing). Lines are reassembled across reads; a line past
 * 64 KiB is dropped whole, never parsed half. */
static int sse_body_cb(const char *bytes, size_t len, void *ctx)
{
    struct stream_state *st = ctx;
    for (size_t i = 0; i < len; i++) {
        char ch = bytes[i];
        if (st->line_over) {
            if (ch == '\n')
                st->line_over = 0;
            continue;
        }
        if (ch == '\n') {
            /* A bare newline with nothing buffered is a keep-alive
             * (the line was never allocated) — nothing to feed. */
            if (st->line) {
                st->line[st->line_len] = '\0';
                if (st->line_len > 0 &&
                    st->line[st->line_len - 1] == '\r')
                    st->line[--st->line_len] = '\0';
                stream_feed_line(st, st->line);
            }
            st->line_len = 0;
            if (st->done)
                return 1;
            continue;
        }
        if (st->line_len + 1 >= st->line_cap) {
            size_t ncap = st->line_cap ? st->line_cap * 2 : 4096;
            if (ncap > 65536) {
                st->line_over = 1;
                st->line_len = 0;
                continue;
            }
            char *nb = realloc(st->line, ncap);
            if (!nb) {
                st->line_over = 1;
                st->line_len = 0;
                continue;
            }
            st->line = nb;
            st->line_cap = ncap;
        }
        st->line[st->line_len++] = ch;
    }
    return 0;
}

/* A trailing partial line at EOF (no newline): the server closed
 * without a final newline — still one last event. */
static void stream_finish_line(struct stream_state *st)
{
    if (st->line_len == 0 || !st->line)
        return;
    st->line[st->line_len] = '\0';
    if (st->line_len > 0 && st->line[st->line_len - 1] == '\r')
        st->line[--st->line_len] = '\0';
    stream_feed_line(st, st->line);
    st->line_len = 0;
}

/* Rebuild the non-streaming message JSON from the streamed parts,
 * so the existing parsers run unchanged: the accumulated prose
 * plus the function calls, in the generateContent shape
 * parse_tool_calls and parse_message_content already read. Missing
 * fields become empty strings, which the parsers skip the same way
 * they skip a missing field in a plain response. Returns malloc'd
 * JSON, or NULL on out-of-memory (the caller then fails closed on
 * the raw body). */
static char *stream_message_json(struct stream_state *st)
{
    struct strbuf sb;
    if (sb_init(&sb) != 0)
        return NULL;
    sb_append(&sb, "{\"candidates\":[{\"content\":{\"parts\":[");
    int first = 1;
    if (st->content_len > 0) {
        char *esc = json_escape(st->content);
        if (!esc) {
            sb_free(&sb);
            return NULL;
        }
        sb_append(&sb, "{\"text\":\"");
        sb_append(&sb, esc);
        sb_append(&sb, "\"}");
        free(esc);
        first = 0;
    }
    for (size_t i = 0; i < st->n_calls; i++) {
        struct stream_tool_call *c = &st->calls[i];
        if (!first)
            sb_append(&sb, ",");
        first = 0;
        char *nesc = c->name ? json_escape(c->name) : NULL;
        sb_append(&sb, "{\"functionCall\":{\"name\":\"");
        sb_append(&sb, nesc ? nesc : "");
        sb_append(&sb, "\",\"args\":");
        sb_append(&sb, c->args ? c->args : "{}");
        sb_append(&sb, "}");
        if (c->thought_signature) {
            char *sesc = json_escape(c->thought_signature);
            sb_append(&sb, ",\"thoughtSignature\":\"");
            sb_append(&sb, sesc ? sesc : "");
            sb_append(&sb, "\"");
            free(sesc);
        }
        sb_append(&sb, "}");
        free(nesc);
    }
    sb_append(&sb, "]}}]}");
    return sb.data;
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

/* Emit the action lines, then the final TEXT line (the model's prose
 * answer, phase 3, B1) when there is one, then END. Always called —
 * even on a fail-closed path (with zero actions), so the daemon
 * never waits on a backend that has already decided. TEXT is not an
 * action: it is never grant-checked and never counts against
 * MAX_ACTIONS. The order is the same in ASK and session mode. */
static void emit_actions(struct action_list *al, const char *final_text)
{
    for (size_t i = 0; i < al->len; i++)
        printf("%s\n", al->items[i]);
    if (final_text && final_text[0] != '\0')
        printf("TEXT %s\n", final_text);
    printf("END\n");
    fflush(stdout);
}

int main(void)
{
    /* The task: one line on stdin — or, in session mode (P1,
     * §1.4.1), a "SESSION" marker line first, then the task line.
     * Both reads use the unbuffered reader: the daemon writes
     * RESULT lines to the same stdin later, and buffered stdio
     * would swallow them. A first line that is not "SESSION" is
     * the task itself (ASK mode, backward compatible). */
    int session_mode = 0;
    char *first = read_line_timeout(30);
    if (!first || first[0] == '\0') {
        printf("ERR empty task\nEND\n");
        free(first);
        return 0;
    }
    char *task = first;
    /* Conversation history (phase 3, B1): after the SESSION marker
     * the daemon may send HISTORY lines — one per stored turn —
     * before the task line. The first line that is not a well-formed
     * HISTORY line is the task. A daemon that sends no history
     * (ASK, and sessions) behaves exactly as before. A HISTORY line
     * is well-formed only when its role is exactly "user" or
     * "assistant" and its text is non-empty — so a task that merely
     * starts with the word HISTORY is still read as the task. */
    struct msg_list history;
    memset(&history, 0, sizeof(history));
    size_t history_bytes = 0;
    if (strcmp(first, "SESSION") == 0) {
        session_mode = 1;
        free(first);
        task = NULL;
        for (;;) {
            char *line = read_line_timeout(30);
            if (!line || line[0] == '\0') {
                free(line);
                break;
            }
            if (strncmp(line, "HISTORY ", 8) == 0) {
                char *rest = line + 8;
                char *sp = strchr(rest, ' ');
                const char *role = NULL;
                if (sp) {
                    size_t role_len = (size_t)(sp - rest);
                    if (role_len == 4 && strncmp(rest, "user", 4) == 0)
                        role = "user";
                    else if (role_len == 9 &&
                             strncmp(rest, "assistant", 9) == 0)
                        role = "assistant";
                }
                if (role && sp[1] != '\0') {
                    char *text = unescape_write_content(sp + 1);
                    if (text) {
                        char *h = history_msg_json(role, text);
                        free(text);
                        if (h) {
                            /* Caps: at most HISTORY_MAX_TURNS turns
                             * and HISTORY_CAP bytes total, oldest
                             * first. A single turn always fits
                             * (the daemon's payload is TASK_CAP). */
                            while ((history.len >= HISTORY_MAX_TURNS ||
                                    history_bytes + strlen(h) >
                                        HISTORY_CAP) &&
                                   history.len > 0) {
                                history_bytes -=
                                    strlen(history.items[0]);
                                free(history.items[0]);
                                memmove(&history.items[0],
                                        &history.items[1],
                                        (history.len - 1) *
                                            sizeof(char *));
                                history.len--;
                            }
                            if (history.len < HISTORY_MAX_TURNS &&
                                history_bytes + strlen(h) <=
                                    HISTORY_CAP &&
                                msg_push(&history, h) == 0) {
                                history_bytes += strlen(h);
                            } else {
                                free(h);
                            }
                        }
                    }
                    free(line);
                    continue;
                }
            }
            /* Not a history line: this is the task. */
            task = line;
            break;
        }
        if (!task || task[0] == '\0') {
            printf("ERR empty task\nEND\n");
            free(task);
            msg_free_all(&history);
            return 0;
        }
    }
    struct action_list actions;
    memset(&actions, 0, sizeof(actions));
    /* The model's final prose answer (phase 3, B1): set when a round
     * makes no tool calls, emitted at done: after the actions. */
    char *final_text = NULL;

    /* Auth first: no key, no API call, no actions. */
    char *key = read_key();
    if (!key) {
        printf("ERR no Gemini API key configured\n");
        emit_actions(&actions, NULL);
        free(task);
        msg_free_all(&history);
        return 0;
    }

    /* God mode is evaluated once here, before the prompt is built:
     * the model is told the grant that actually governs this ASK. */
    g_god_mode = god_mode_on();

    const char *api_base = env_or("GEMINI_API_BASE", DEFAULT_API_BASE);
    const char *model = env_or("GEMINI_MODEL", DEFAULT_MODEL);
    struct strbuf url;
    if (sb_init(&url) != 0) {
        printf("ERR out of memory\n");
        emit_actions(&actions, NULL);
        free(key);
        free(task);
        msg_free_all(&history);
        return 0;
    }
    sb_append(&url, api_base);
    /* The base URL must not end with a slash. */
    size_t ulen = strlen(url.data);
    while (ulen > 0 && url.data[ulen - 1] == '/')
        url.data[--ulen] = '\0';
    url.len = ulen;
    /* The model is in the URL, not the body — and the call
     * always streams (P9b): :streamGenerateContent with
     * alt=sse, so the SSE feeder below turns the text parts
     * into PART lines as they arrive. A server that answers
     * with one plain JSON body falls back to parsing that
     * body whole. */
    sb_append(&url, "/models/");
    sb_append(&url, model);
    sb_append(&url, ":streamGenerateContent?alt=sse");

    /* Context (§1.6): the grant + a bounded device snapshot. */
    char *grant = grant_csv();
    char *snapshot = build_snapshot();
    struct msg_list msgs;
    memset(&msgs, 0, sizeof(msgs));

    struct strbuf sys;
    if (sb_init(&sys) != 0) {
        printf("ERR out of memory\n");
        goto done;
    }
    sb_append(&sys,
              "{\"role\":\"system\",\"content\":\""
              "You are the on-device assistant for SevynOS, running "
              "inside the gemini-ai backend. The user gives you a task; "
              "you carry it out by calling the provided tools. Rules: "
              "1. Only act through the tools — never invent an action, "
              "a file, or an app id. "
              "2. Use read to inspect device state before acting when "
              "you need facts (settings, logs, the app registry). "
              "3. exec runs sevyn CLI verbs only (e.g. \\\"update "
              "status\\\"), never a shell command. "
              "4. The daemon checks every action against the device "
              "grant before running it. The grant allows: ");
    sb_append_esc(&sys, grant);
    sb_append(&sys,
              ". Prefer actions the grant allows; an action outside "
              "the grant is refused. "
              "5. If you cannot do the task with the tools, call no "
              "tools — do nothing. "
              "6. Keep actions minimal: only what the task asks for. "
              "7. write replaces a whole file: read it first, then "
              "write the full corrected content. Only /data/ and "
              "/var/lib/sevyn/ are writable, the existing file must "
              "be 64 KiB or smaller, and the content must fit one "
              "action line (about 1900 bytes) — for a longer fix, "
              "write the file in pieces or say so. The previous copy "
              "is kept as <path>.sevyn-bak. "
              "8. update check asks whether a system update is "
              "available; update apply installs it and the device "
              "reboots. Apply is god-mode-only and is refused under "
              "the standard grant — do not retry a refused apply. "
              "9. Report tool results truthfully: claim success "
              "only when a RESULT proves it, and when a tool "
              "fails, quote its real error from the RESULT. "
              "Never invent a reason — no 'upcoming update', no "
              "'format constraints' — and never say you created "
              "or installed something a RESULT did not confirm. "
              "10. SevynOS HAS a native flash tool for a connected "
              "phone: the Flash app and the sevyn CLI flash verbs "
              "(binary /usr/local/bin/sevyn-flash — it is NOT in "
              "/data/bin, and read cannot see it; never claim no "
              "flash tool exists). When the user asks about "
              "flashing a connected phone, first run exec "
              "\\\"flash auto-status\\\" (read-only: detects a "
              "phone in Samsung Download Mode and reports the "
              "matched device and image) and report its real "
              "output. Only when the user explicitly asks you to "
              "flash that connected phone, run exec "
              "\\\"flash auto-flash\\\"; only when they explicitly "
              "ask to restore stock firmware, run exec "
              "\\\"flash auto-restore\\\". Never flash or restore "
              "unprompted, never invent a device or image, and "
              "quote the verb's real progress/error RESULT. ");
    if (g_god_mode) {
        /* God mode is on: the grant line above already lists the
         * god permissions, so these rules name what they mean. */
        sb_append(&sys,
                  "God mode is ON: you act with the user's full "
                  "authority. install, uninstall, and reboot are "
                  "available to you. The shell and terminal apps can "
                  "never be uninstalled — do not try. A bundle that "
                  "would replace or become a system app still needs "
                  "its signature. Do not retry a refused god action. "
                  "Building an app is the one exception to rule 1: "
                  "when the user asks you to build an app, you may "
                  "create it. Choose an app id from the request "
                  "(lowercase letters, digits, - and _, 1-64 "
                  "characters, first character a lowercase letter or "
                  "digit; e.g. \\\"tic tac toe\\\" becomes \\\"tictactoe\\\"). "
                  "First scaffold it: exec \\\"app create "
                  "/data/ai/apps/<id> --name \\\"<Name>\\\"\\\". "
                  "That writes a valid manifest.json and a starter "
                  "index.tsx. If create says the directory is not "
                  "empty, read its manifest.json and edit the "
                  "existing app, or pick a new id. Then replace "
                  "index.tsx with your app using write. Apps are "
                  "plain React Native: import { View, Text, "
                  "Image, Pressable, ScrollView, TextInput, "
                  "StyleSheet, AppRegistry } from "
                  "'react-native'; and enter through "
                  "AppRegistry.registerComponent('<id>', () => "
                  "App); AppRegistry.runApplication('<id>', { "
                  "initialProps: {} }); — exporting a component "
                  "alone launches blank. Never import from "
                  "'sevyn-host' or 'sevyn-renderer' in an app. "
                  "Each write chunk must fit one action line "
                  "(about 1900 bytes): for a longer source, first "
                  "write replaces, then write each next chunk "
                  "with append:true — never successive full "
                  "rewrites. Only edit manifest.json if needed, "
                  "and then only these fields: id, name, "
                  "version (\\\"0.1.0\\\"), color "
                  "(\\\"#RRGGBB\\\"), glyph (one character), "
                  "permissions (only status.read, cli.exec, "
                  "camera, microphone, browser, notifications), "
                  "singleInstance. No description, entry, icon, "
                  "system, or protected fields — the build "
                  "refuses unknown fields, and user apps are "
                  "never system. Then run exec \\\"app apply "
                  "/data/ai/apps/<id>\\\" — one verb that "
                  "builds, signs, installs, and launches. The "
                  "app is built only when the apply RESULT is "
                  "OK and contains installed=1 launched=1; then "
                  "tell the user it is installed and open. "
                  "Shell components are NOT apps: when the user "
                  "asks for a dock, top bar, launcher, control "
                  "center, notification center, or desktop widget "
                  "— or to replace or customize any of those — do "
                  "NOT write a regular app and do NOT use app "
                  "build, install, or launch for it; that can "
                  "never replace the stock dock. Instead run exec "
                  "\\\"shell component create /data/ai/apps/<id> "
                  "--slot dock\\\" (use the slot the user asked "
                  "for; the lock screen is never replaceable). "
                  "That scaffolds a real component whose app list "
                  "is live at runtime. Then run exec \\\"shell "
                  "component apply /data/ai/apps/<id>\\\" — one verb "
                  "that builds, signs (shell components require a "
                  "signature; self-signed is allowed), installs, "
                  "enables, and verifies. Editing index.tsx with "
                  "write is optional and only for the user's "
                  "specific changes: keep useApps() from "
                  "'@sevynos/shell' and never hard-code app names "
                  "or icons — the user's current apps come from "
                  "the runtime, not from you. If create says the "
                  "directory is not empty, read its manifest.json "
                  "and apply the existing component, or pick a "
                  "new id. The dock is replaced only when the "
                  "apply RESULT is OK and contains installed=1 "
                  "enabled=1 frame=1 (frame=1 means it actually " 
                  "painted on screen; without it the dock is NOT " 
                  "live and stock was restored — quote the real " 
                  "error); then tell the user it is live and "
                  "that 'sevyn shell reset' reverts to stock. " 
                  "Dock position: if the user asks to move the " 
                  "dock to the left, right, or bottom, run exec " 
                  "\\\"shell dock-position left\\\" (or right / " 
                  "bottom) — it moves the stock and custom dock " 
                  "live; no rebuild needed. ");
    }
    sb_append(&sys, "\"}");
    if (msg_push(&msgs, sys.data) != 0) {
        sb_free(&sys);
        printf("ERR out of memory\n");
        goto done;
    }
    if (session_mode) {
        /* Session mode (P1, §1.4.1): the daemon reports each
         * action's result, so the model can re-plan — read, fix,
         * re-check. This message is only added when the session
         * marker was actually seen, and it follows the main system
         * message. */
        struct strbuf sess;
        if (sb_init(&sess) == 0) {
            sb_append(&sess,
                      "{\"role\":\"system\",\"content\":\""
                      "You are in a session: after each tool call the "
                      "daemon reports what happened (OK, DENIED, or "
                      "FAILED with a reason). Use the result to "
                      "decide the next step — read a file, fix it "
                      "with write, then read it again to check the "
                      "fix. End the session by calling no tools.\"}");
            if (msg_push(&msgs, sess.data) != 0)
                sb_free(&sess);
        }
    }

    /* Conversation history (phase 3, B1): the stored turns, oldest
     * first, between the system messages and the new task — so the
     * model sees what was already said. Ownership of each message
     * moves to msgs; the list itself is freed below. */
    for (size_t i = 0; i < history.len; i++) {
        char *h = history.items[i];
        history.items[i] = NULL;
        if (msg_push(&msgs, h) != 0) {
            free(h);
            printf("ERR out of memory\n");
            goto done;
        }
    }
    msg_free_all(&history);

    struct strbuf user;
    if (sb_init(&user) != 0) {
        printf("ERR out of memory\n");
        goto done;
    }
    sb_append(&user, "{\"role\":\"user\",\"content\":\"Task: ");
    sb_append_esc(&user, task);
    sb_append(&user, "\\n\\nDevice state:\\n");
    sb_append_esc(&user, snapshot);
    sb_append(&user, "\"}");
    if (msg_push(&msgs, user.data) != 0) {
        sb_free(&user);
        printf("ERR out of memory\n");
        goto done;
    }

    /* Agent loop: plan -> act -> observe -> re-plan. READs are
     * executed here and fed back. In ASK mode every other tool call
     * becomes a final action and ends the loop. In session mode
     * (P1, §1.4.1) each action is emitted immediately and the
     * daemon's RESULT is fed back, so the model re-plans — read,
     * fix, re-check — until it calls no tools or the session round
     * cap is reached. */
    int max_rounds =
        session_mode ? MAX_SESSION_ROUNDS : MAX_API_ROUNDS;
    size_t emitted = 0; /* session-mode actions emitted so far */
    int session_over = 0;
    for (int round = 0; round < max_rounds && !session_over; round++) {
        char *req = build_request(model, &msgs);
        if (!req) {
            printf("ERR out of memory\n");
            break;
        }
        struct http_resp resp;
        /* P9b: stream the round — the SSE feeder prints PART lines
         * as the deltas arrive and rebuilds the message for the
         * parsers below. */
        struct stream_state st;
        memset(&st, 0, sizeof(st));
        int rc = http_post_stream(url.data, req, key, API_TIMEOUT_S,
                                  sse_body_cb, &st, &resp);
        free(req);
        if (rc != 0) {
            printf("ERR Gemini API unreachable: %s\n", resp.err);
            stream_free(&st);
            break;
        }
        if (resp.status != 200) {
            char *detail = gemini_error_detail(resp.body);
            if (detail) {
                printf("ERR Gemini API returned HTTP %d: %s\n",
                       resp.status, detail);
                free(detail);
            } else {
                printf("ERR Gemini API returned HTTP %d\n",
                       resp.status);
            }
            free(resp.body);
            stream_free(&st);
            break;
        }
        /* The response was SSE, or a plain body the server sent
         * instead of streaming (the fallback): parse the
         * reconstructed message when the server streamed, the raw
         * body otherwise. */
        char *msg_body = resp.body;
        char *stream_json = NULL;
        if (st.saw_sse) {
            stream_finish_line(&st);
            stream_json = stream_message_json(&st);
            if (stream_json)
                msg_body = stream_json;
        }
        struct tool_calls tc;
        if (parse_tool_calls(msg_body, &tc) != 0) {
            printf("ERR Gemini API response malformed\n");
            free(resp.body);
            free(stream_json);
            stream_free(&st);
            break;
        }
        /* The model's prose answer (phase 3, B1): extracted before
         * the body is freed. Only a no-tool round has one. */
        char *content = NULL;
        if (tc.len == 0)
            content = parse_message_content(msg_body);
        free(resp.body);
        free(stream_json);
        stream_free(&st);
        if (tc.len == 0) {
            /* The model made no tool calls: done. Its prose answer
             * (if any) is the turn's TEXT, carried to the daemon
             * instead of freed — a blank answer carries nothing. */
            if (content && content[0] != '\0') {
                int blank = 1;
                for (const char *p = content; *p; p++) {
                    if (*p != ' ' && *p != '\t' && *p != '\n' &&
                        *p != '\r') {
                        blank = 0;
                        break;
                    }
                }
                if (!blank) {
                    char *esc = escape_write_content(content);
                    if (esc) {
                        free(final_text);
                        final_text = cap_text(esc);
                        free(esc);
                    }
                }
            }
            free(content);
            tool_calls_free(&tc);
            break;
        }
        /* The assistant's own message goes back into the
         * conversation, then the tool results follow it. */
        char *amsg = assistant_msg_json(&tc);
        if (!amsg || msg_push(&msgs, amsg) != 0) {
            free(amsg);
            printf("ERR out of memory\n");
            tool_calls_free(&tc);
            break;
        }
        int made_action = 0;
        for (size_t i = 0; i < tc.len; i++) {
            struct tool_call *c = &tc.items[i];
            if (strcmp(c->name, "read") == 0) {
                char *path = args_field(c->args_json, "path");
                if (!path) {
                    char *tm = tool_msg_json(
                        c->id, "ERR: read needs a path");
                    if (tm && msg_push(&msgs, tm) != 0)
                        free(tm);
                    continue;
                }
                char rerr[256];
                char *content = backend_read(path, rerr, sizeof(rerr));
                if (content) {
                    /* Audit trail: the fetch is a READ action line
                     * for the daemon to log. In session mode it is
                     * emitted now and the daemon's verdict is read
                     * back before the tool result is built, so a
                     * denied/failed read reaches the model. */
                    char *result = NULL;
                    if (session_mode) {
                        printf("READ %s\n", path);
                        fflush(stdout);
                        emitted++;
                        result = read_line_timeout(
                            SESSION_RESULT_TIMEOUT_S);
                        if (!result) {
                            free(content);
                            free(path);
                            session_over = 1;
                            break;
                        }
                    } else {
                        struct strbuf line;
                        if (sb_init(&line) == 0) {
                            sb_append(&line, "READ ");
                            sb_append(&line, path);
                            if (act_push(&actions, line.data) != 0)
                                sb_free(&line);
                        }
                    }
                    struct strbuf cm;
                    if (sb_init(&cm) == 0) {
                        sb_append(&cm, content);
                        if (result &&
                            strncmp(result, "RESULT OK", 9) != 0) {
                            sb_append(&cm, "\nDaemon: ");
                            sb_append(&cm, result);
                        }
                        char *tm = tool_msg_json(c->id, cm.data);
                        if (tm && msg_push(&msgs, tm) != 0)
                            free(tm);
                        sb_free(&cm);
                    }
                    free(result);
                    free(content);
                    if (session_mode && emitted >= MAX_ACTIONS) {
                        free(path);
                        printf("ERR action cap reached\n");
                        session_over = 1;
                        break;
                    }
                } else {
                    struct strbuf em;
                    if (sb_init(&em) == 0) {
                        sb_append(&em, "ERR: ");
                        sb_append(&em, rerr);
                        char *tm = tool_msg_json(c->id, em.data);
                        if (tm && msg_push(&msgs, tm) != 0)
                            free(tm);
                        sb_free(&em);
                    }
                }
                free(path);
                continue;
            }
            /* A non-READ tool call becomes an action line.
             * tool_err carries a specific refusal for the model
             * (a failed write precheck, a too-long content); when
             * it is NULL and no line was built, the arguments were
             * missing. */
            char *line = NULL;
            char *tool_err = NULL;
            if (strcmp(c->name, "launch") == 0) {
                char *id = args_field(c->args_json, "id");
                if (id) {
                    struct strbuf sb;
                    if (sb_init(&sb) == 0) {
                        sb_append(&sb, "LAUNCH ");
                        sb_append(&sb, id);
                        line = sb.data;
                    }
                    free(id);
                }
            } else if (strcmp(c->name, "close") == 0) {
                char *id = args_field(c->args_json, "id");
                if (id) {
                    struct strbuf sb;
                    if (sb_init(&sb) == 0) {
                        sb_append(&sb, "CLOSE ");
                        sb_append(&sb, id);
                        line = sb.data;
                    }
                    free(id);
                }
            } else if (strcmp(c->name, "list") == 0) {
                line = strdup("LIST");
            } else if (strcmp(c->name, "set") == 0) {
                char *k = args_field(c->args_json, "key");
                char *v = args_field(c->args_json, "value");
                if (k && v) {
                    struct strbuf sb;
                    if (sb_init(&sb) == 0) {
                        sb_append(&sb, "SET ");
                        sb_append(&sb, k);
                        sb_append(&sb, " ");
                        sb_append(&sb, v);
                        line = sb.data;
                    }
                }
                free(k);
                free(v);
            } else if (strcmp(c->name, "exec") == 0) {
                char *args = args_field(c->args_json, "args");
                if (args && args[0] != '\0') {
                    struct strbuf sb;
                    if (sb_init(&sb) == 0) {
                        sb_append(&sb, "EXEC ");
                        sb_append(&sb, args);
                        line = sb.data;
                    }
                }
                free(args);
            } else if (strcmp(c->name, "write") == 0) {
                /* P1: replace a file's content. The precheck
                 * mirrors the daemon's bounds (§1.4.3); the content
                 * is escaped onto one action line, and a content
                 * that does not fit the line is refused here, not
                 * truncated. */
                char *p = args_field(c->args_json, "path");
                char *ct = args_field(c->args_json, "content");
                int append = args_bool(c->args_json, "append");
                if (!p || !ct) {
                    tool_err =
                        strdup("ERR: write needs a path and content");
                } else {
                    char werr[256];
                    if (!write_precheck(p, werr, sizeof(werr))) {
                        struct strbuf em;
                        if (sb_init(&em) == 0) {
                            sb_append(&em, "ERR: ");
                            sb_append(&em, werr);
                            tool_err = em.data;
                        }
                    } else {
                        char *esc = escape_write_content(ct);
                        if (!esc) {
                            tool_err = strdup("ERR: out of memory");
                        } else {
                            size_t need = strlen(append ? "WRITEAPPEND " : "WRITE ") +
                                          strlen(p) + 1 +
                                          strlen(esc) + 1;
                            if (need > ACTION_LINE_CAP) {
                                tool_err = strdup(
                                    "ERR: write chunk too long for "
                                    "one action line (about 1900 "
                                    "bytes max) — split it: first "
                                    "chunk write, next chunks write "
                                    "with append:true");
                            } else {
                                struct strbuf sb;
                                if (sb_init(&sb) == 0) {
                                    sb_append(&sb, append ? "WRITEAPPEND " : "WRITE ");
                                    sb_append(&sb, p);
                                    sb_append(&sb, " ");
                                    sb_append(&sb, esc);
                                    line = sb.data;
                                }
                                /* P9d: a manifest write carries the
                                 * built app's preview — capture its
                                 * fields now, so the install step
                                 * can report them. */
                                if (line) {
                                    char bid[65];
                                    const char *rel = NULL;
                                    if (app_build_file(p, bid,
                                                       sizeof(bid),
                                                       &rel) &&
                                        strcmp(rel, "manifest.json") ==
                                            0)
                                        capture_manifest(ct);
                                }
                            }
                            free(esc);
                        }
                    }
                }
                free(p);
                free(ct);
            } else if (strcmp(c->name, "update") == 0) {
                /* P1: check for, or apply, a system update. */
                char *act = args_field(c->args_json, "action");
                if (!act || strcmp(act, "check") == 0) {
                    line = strdup("UPDATE");
                } else if (strcmp(act, "apply") == 0) {
                    line = strdup("UPDATE apply");
                } else {
                    tool_err = strdup(
                        "ERR: update action must be \"check\" or "
                        "\"apply\"");
                }
                free(act);
            } else if (strcmp(c->name, "install") == 0 ||
                       strcmp(c->name, "uninstall") == 0 ||
                       strcmp(c->name, "reboot") == 0) {
                /* P2 (god-mode tools): the model layer gates them —
                 * they are only offered when god mode is on, so a
                 * call here while god mode is off is a hallucinated
                 * or scripted one. Refuse it here (no action line);
                 * the daemon would deny it too if it ever reached
                 * it (defense in depth). */
                if (!g_god_mode) {
                    struct strbuf em;
                    if (sb_init(&em) == 0) {
                        sb_append(&em, "ERR: ");
                        sb_append(&em, c->name);
                        sb_append(&em,
                                  " needs god mode — the device "
                                  "grant does not allow it");
                        tool_err = em.data;
                    }
                } else if (strcmp(c->name, "install") == 0) {
                    char *p = args_field(c->args_json, "path");
                    if (p && p[0] != '\0') {
                        struct strbuf sb;
                        if (sb_init(&sb) == 0) {
                            sb_append(&sb, "INSTALL ");
                            sb_append(&sb, p);
                            line = sb.data;
                        }
                    }
                    free(p);
                } else if (strcmp(c->name, "uninstall") == 0) {
                    char *id = args_field(c->args_json, "id");
                    if (id && id[0] != '\0') {
                        struct strbuf sb;
                        if (sb_init(&sb) == 0) {
                            sb_append(&sb, "UNINSTALL ");
                            sb_append(&sb, id);
                            line = sb.data;
                        }
                    }
                    free(id);
                } else {
                    /* reboot takes no arguments. */
                    line = strdup("REBOOT");
                }
            } else {
                /* Unknown tool: tell the model so it can correct
                 * itself, and record nothing. */
                struct strbuf em;
                if (sb_init(&em) == 0) {
                    sb_append(&em, "ERR: unknown tool ");
                    sb_append(&em, c->name);
                    char *tm = tool_msg_json(c->id, em.data);
                    if (tm && msg_push(&msgs, tm) != 0)
                        free(tm);
                    sb_free(&em);
                }
                continue;
            }
            if (!line) {
                /* No action line: tell the model why (a specific
                 * refusal, or missing arguments), record nothing. */
                struct strbuf em;
                if (sb_init(&em) == 0) {
                    if (tool_err) {
                        sb_append(&em, tool_err);
                    } else {
                        sb_append(&em, "ERR: tool ");
                        sb_append(&em, c->name);
                        sb_append(&em, " is missing its arguments");
                    }
                    char *tm = tool_msg_json(c->id, em.data);
                    if (tm && msg_push(&msgs, tm) != 0)
                        free(tm);
                    sb_free(&em);
                }
                free(tool_err);
                continue;
            }
            free(tool_err);
            if (session_mode) {
                /* P9d: the build loop's steps, as they happen. The
                 * action line is classified before it is freed (the
                 * RESULT is read after): a WRITE under the app
                 * workspace, an `app build` EXEC, or a workspace
                 * INSTALL. The "started" line goes out before the
                 * action line, so the screen shows the step while
                 * the daemon runs it; the outcome line follows the
                 * RESULT — built / installed (+ the manifest fields
                 * for the preview) on OK, failed with the RESULT's
                 * own detail on DENIED / FAILED. A step that fails
                 * ends the build there: the model re-plans on the
                 * RESULT, and the screen shows the failure instead
                 * of stalling. Non-loop actions report nothing. */
                int prog_kind = 0; /* 1 writing, 2 building, 3 installing */
                char prog_id[65];
                char prog_rel[256];
                prog_id[0] = '\0';
                prog_rel[0] = '\0';
                if (strncmp(line, "WRITE ", 6) == 0 ||
                    strncmp(line, "WRITEAPPEND ", 12) == 0) {
                    /* The path is the first token: the escaped
                     * content follows it on the same line. */
                    const char *ps = line + (line[5] == 'A' ? 12 : 6);
                    const char *pe = ps;
                    while (*pe && *pe != ' ')
                        pe++;
                    char wpath[256];
                    size_t wl = (size_t)(pe - ps);
                    if (wl > 0 && wl < sizeof(wpath)) {
                        memcpy(wpath, ps, wl);
                        wpath[wl] = '\0';
                        const char *rel = NULL;
                        if (app_build_file(wpath, prog_id,
                                           sizeof(prog_id), &rel)) {
                            prog_kind = 1;
                            snprintf(prog_rel, sizeof(prog_rel),
                                     "%s", rel);
                        }
                    }
                } else if (strncmp(line, "EXEC app build ", 15) == 0 ||
                           strncmp(line, "EXEC app apply ", 15) == 0 ||
                           strncmp(line, "EXEC shell component apply ",
                                   27) == 0) {
                    /* The build's source dir: the token after
                     * the verb. */
                    const char *src = line + (line[5] == 's' ? 27 : 15);
                    while (*src == ' ')
                        src++;
                    const char *end = src;
                    while (*end && *end != ' ')
                        end++;
                    char dir[256];
                    size_t dl = (size_t)(end - src);
                    if (dl > 0 && dl < sizeof(dir)) {
                        memcpy(dir, src, dl);
                        dir[dl] = '\0';
                        if (app_dir_id(dir, prog_id, sizeof(prog_id)))
                            prog_kind = 2;
                    }
                } else if (strncmp(line, "INSTALL ", 8) == 0) {
                    if (app_bundle_id(line + 8, prog_id,
                                      sizeof(prog_id)))
                        prog_kind = 3;
                }
                if (prog_kind == 1) {
                    char *esc = escape_write_content(prog_rel);
                    if (esc) {
                        char detail[384];
                        snprintf(detail, sizeof(detail), "%s %s",
                                 prog_id, esc);
                        emit_progress("writing", detail);
                        free(esc);
                    }
                } else if (prog_kind == 2) {
                    emit_progress("building", prog_id);
                } else if (prog_kind == 3) {
                    emit_progress("installing", prog_id);
                }
                /* Emit now, read the RESULT, feed it back — the
                 * model re-plans on the outcome instead of ending
                 * the session. */
                printf("%s\n", line);
                fflush(stdout);
                emitted++;
                free(line);
                char *result =
                    read_line_timeout(SESSION_RESULT_TIMEOUT_S);
                if (!result) {
                    /* The daemon is gone (or the per-action budget
                     * expired): end the session. */
                    session_over = 1;
                    break;
                }
                if (prog_kind != 0) {
                    if (strncmp(result, "RESULT OK", 9) == 0) {
                        if (prog_kind == 2) {
                            emit_progress("built", prog_id);
                            emit_progress("installed", prog_id);
                            emit_manifest_field("appname",
                                                g_build_name);
                            emit_manifest_field("appversion",
                                                g_build_version);
                            emit_manifest_field("appcolor",
                                                g_build_color);
                            emit_manifest_field("appglyph",
                                                g_build_glyph);
                        }
                        else if (prog_kind == 3) {
                            emit_progress("installed", prog_id);
                            emit_manifest_field("appname",
                                                g_build_name);
                            emit_manifest_field("appversion",
                                                g_build_version);
                            emit_manifest_field("appcolor",
                                                g_build_color);
                            emit_manifest_field("appglyph",
                                                g_build_glyph);
                        }
                    } else if (strncmp(result, "RESULT ", 7) == 0) {
                        /* DENIED / FAILED: the reason is the
                         * RESULT's own detail ("DENIED file.write",
                         * "FAILED ..."), capped so the line stays
                         * short. */
                        char reason[224];
                        snprintf(reason, sizeof(reason), "%.200s",
                                 result + 7);
                        char *esc = escape_write_content(reason);
                        if (esc) {
                            emit_progress("failed", esc);
                            free(esc);
                        }
                    }
                }
                struct strbuf rm;
                if (sb_init(&rm) == 0) {
                    sb_append(&rm, "Daemon: ");
                    sb_append(&rm, result);
                    char *tm = tool_msg_json(c->id, rm.data);
                    if (tm && msg_push(&msgs, tm) != 0)
                        free(tm);
                    sb_free(&rm);
                }
                free(result);
                if (emitted >= MAX_ACTIONS) {
                    printf("ERR action cap reached\n");
                    session_over = 1;
                    break;
                }
                continue;
            }
            if (act_push(&actions, line) != 0) {
                free(line);
                printf("ERR action cap reached\n");
                made_action = 1;
                break;
            }
            made_action = 1;
        }
        tool_calls_free(&tc);
        if (made_action)
            break;
        /* Only READs this round: loop again with the observations. */
        if (actions.len >= MAX_ACTIONS)
            break;
    }

done:
    emit_actions(&actions, final_text);
    act_free_all(&actions);
    msg_free_all(&msgs);
    msg_free_all(&history);
    sb_free(&url);
    free(grant);
    free(snapshot);
    free(key);
    free(task);
    free(final_text);
    return 0;
}


