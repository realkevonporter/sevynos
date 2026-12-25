/* See gamepad_client.h for the daemon contract. WPE-free on
 * purpose: parsing/diffing/socket framing unit-test in
 * tests/test_unit.c, the WPE GObject glue lives in gamepad_wpe.c.
 */
#define _GNU_SOURCE
#include "gamepad_client.h"
#include "json.h"

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static double clamp(double v, double lo, double hi)
{
    if (isnan(v))
        return 0;
    if (v < lo)
        return lo;
    if (v > hi)
        return hi;
    return v;
}

static void copy_str(char *dst, size_t cap, const char *src)
{
    if (!src)
        src = "";
    snprintf(dst, cap, "%s", src);
}

/* --- parsing ------------------------------------------------------ */

static bool parse_pad(const Json *obj, SevynGamepadState *pad,
                      bool default_connected)
{
    if (!obj || obj->type != JSON_OBJ)
        return false;
    memset(pad, 0, sizeof(*pad));
    pad->index = (int)json_obj_get_num(obj, "index", -1);
    pad->connected = json_obj_get_bool(obj, "connected", default_connected);
    pad->has_rumble = json_obj_get_bool(obj, "hasRumble",
                        json_obj_get_bool(obj, "has_rumble",
                        json_obj_get_bool(obj, "rumble", false)));

    const char *name = json_obj_get_str(obj, "name", NULL);
    const char *id = json_obj_get_str(obj, "id", NULL);
    Json *id_num = json_obj_get(obj, "id");
    if (id && *id) {
        copy_str(pad->id, sizeof(pad->id), id);
    } else if (id_num && id_num->type == JSON_NUM) {
        snprintf(pad->id, sizeof(pad->id), "%lld",
                 (long long)id_num->num);
    } else if (pad->index >= 0) {
        snprintf(pad->id, sizeof(pad->id), "gamepad-%d", pad->index);
    } else if (name && *name) {
        copy_str(pad->id, sizeof(pad->id), name);
    } else {
        return false;               /* no identity: not a pad */
    }
    /* Gamepad.id in the page is the human name; fall back to the
     * daemon id so it is never empty. */
    copy_str(pad->name, sizeof(pad->name),
             (name && *name) ? name : pad->id);

    /* Daemon shape: "buttons"/"axes" are counts and the state
     * rides in button_values/button_pressed/axis_values. */
    Json *values = json_obj_get(obj, "button_values");
    Json *pressed_list = json_obj_get(obj, "button_pressed");
    if (values && values->type == JSON_ARR) {
        size_t n = values->len < SEVYN_GAMEPAD_BUTTONS
                       ? values->len : SEVYN_GAMEPAD_BUTTONS;
        for (size_t i = 0; i < n; i++) {
            if (values->items[i]->type == JSON_NUM)
                pad->button_value[i] =
                    clamp(values->items[i]->num, 0, 1);
            pad->button_pressed[i] =
                pressed_list && pressed_list->type == JSON_ARR &&
                i < pressed_list->len &&
                pressed_list->items[i]->type == JSON_BOOL
                    ? pressed_list->items[i]->boolean
                    : pad->button_value[i] >= 0.5;
        }
    }
    Json *axis_values = json_obj_get(obj, "axis_values");
    if (axis_values && axis_values->type == JSON_ARR) {
        size_t n = axis_values->len < SEVYN_GAMEPAD_AXES
                       ? axis_values->len : SEVYN_GAMEPAD_AXES;
        for (size_t i = 0; i < n; i++)
            if (axis_values->items[i]->type == JSON_NUM)
                pad->axes[i] = clamp(axis_values->items[i]->num, -1, 1);
    }
    Json *buttons = json_obj_get(obj, "buttons");
    if (buttons && buttons->type == JSON_ARR) {
        size_t n = buttons->len < SEVYN_GAMEPAD_BUTTONS
                       ? buttons->len : SEVYN_GAMEPAD_BUTTONS;
        for (size_t i = 0; i < n; i++) {
            Json *b = buttons->items[i];
            double value = 0;
            bool pressed;
            if (b->type == JSON_OBJ) {
                value = json_obj_get_num(b, "value", 0);
                pressed = json_obj_get_bool(b, "pressed", value >= 0.5);
            } else if (b->type == JSON_NUM) {
                value = b->num;
                pressed = value >= 0.5;
            } else if (b->type == JSON_BOOL) {
                value = b->boolean ? 1 : 0;
                pressed = b->boolean;
            } else {
                continue;
            }
            pad->button_value[i] = clamp(value, 0, 1);
            pad->button_pressed[i] = pressed;
        }
    }
    Json *axes = json_obj_get(obj, "axes");
    if (axes && axes->type == JSON_ARR) {
        size_t n = axes->len < SEVYN_GAMEPAD_AXES
                       ? axes->len : SEVYN_GAMEPAD_AXES;
        for (size_t i = 0; i < n; i++)
            if (axes->items[i]->type == JSON_NUM)
                pad->axes[i] = clamp(axes->items[i]->num, -1, 1);
    }
    return true;
}

bool sevyn_gamepad_parse_message(const char *text,
                                 SevynGamepadState *out, int max,
                                 int *n_out, bool *is_snapshot)
{
    *n_out = 0;
    *is_snapshot = false;
    if (!text || max <= 0)
        return false;
    Json *doc = json_parse(text);
    if (!doc)
        return false;

    bool ok = false;
    const Json *list = NULL;
    if (doc->type == JSON_ARR) {
        list = doc;
        *is_snapshot = true;
    } else if (doc->type == JSON_OBJ) {
        const char *type = json_obj_get_str(doc, "type", "");
        Json *pads = json_obj_get(doc, "pads");
        if (!pads || pads->type != JSON_ARR)
            pads = json_obj_get(doc, "gamepads");
        Json *single = json_obj_get(doc, "pad");
        if (!single || single->type != JSON_OBJ)
            single = json_obj_get(doc, "gamepad");
        if (pads && pads->type == JSON_ARR) {
            list = pads;
            *is_snapshot = true;
        } else if (single && single->type == JSON_OBJ) {
            bool connected = strcmp(type, "disconnected") != 0 &&
                             strcmp(type, "removed") != 0;
            if (parse_pad(single, &out[0], connected)) {
                if (!connected)
                    out[0].connected = false;
                *n_out = 1;
                ok = true;
            }
        } else if (strcmp(type, "disconnected") == 0 ||
                   strcmp(type, "removed") == 0) {
            /* Index-only: identity comes from the store. */
            memset(&out[0], 0, sizeof(out[0]));
            out[0].index = (int)json_obj_get_num(doc, "index", -1);
            out[0].connected = false;
            out[0].partial = true;
            snprintf(out[0].id, sizeof(out[0].id), "gamepad-%d",
                     out[0].index);
            *n_out = out[0].index >= 0 ? 1 : 0;
            ok = *n_out == 1;
        } else if (json_obj_get(doc, "buttons") ||
                   json_obj_get(doc, "axes")) {
            /* {"type":"state","index":N,"buttons":[values],
             *  "pressed":[bools],"axes":[...]} or a bare pad. */
            if (parse_pad(doc, &out[0], true)) {
                Json *pressed_list = json_obj_get(doc, "pressed");
                if (pressed_list && pressed_list->type == JSON_ARR) {
                    size_t n = pressed_list->len < SEVYN_GAMEPAD_BUTTONS
                                   ? pressed_list->len
                                   : SEVYN_GAMEPAD_BUTTONS;
                    for (size_t i = 0; i < n; i++)
                        if (pressed_list->items[i]->type == JSON_BOOL)
                            out[0].button_pressed[i] =
                                pressed_list->items[i]->boolean;
                }
                if (strcmp(type, "state") == 0 && out[0].index >= 0 &&
                    !json_obj_get(doc, "name"))
                    out[0].partial = true;
                *n_out = 1;
                ok = true;
            }
        }
        /* Anything else ({"ok":true} acks, errors) is not pad data. */
    }
    if (list) {
        ok = true;                  /* even when empty: all gone */
        for (size_t i = 0; i < list->len && *n_out < max; i++) {
            SevynGamepadState pad;
            if (parse_pad(list->items[i], &pad, true) && pad.connected)
                out[(*n_out)++] = pad;
        }
    }
    json_free(doc);
    return ok;
}

/* --- diffing store -------------------------------------------------- */

static int store_find(const SevynGamepadStore *store,
                      const SevynGamepadState *pad)
{
    for (int i = 0; i < store->count; i++)
        if (strcmp(store->pads[i].id, pad->id) == 0)
            return i;
    /* Index-only updates (daemon state/disconnected events) carry
     * a synthetic id; the stable daemon index is their identity. */
    if (pad->partial && pad->index >= 0)
        for (int i = 0; i < store->count; i++)
            if (store->pads[i].index == pad->index)
                return i;
    return -1;
}

static void emit_changes(const SevynGamepadState *old,
                         const SevynGamepadState *pad,
                         const SevynGamepadEvents *events, void *userdata)
{
    if (!events)
        return;
    for (int i = 0; i < SEVYN_GAMEPAD_BUTTONS; i++) {
        bool changed = !old ||
                       old->button_pressed[i] != pad->button_pressed[i] ||
                       fabs(old->button_value[i] - pad->button_value[i]) > 0.01;
        if (changed && (pad->button_pressed[i] || old) && events->button)
            events->button(userdata, pad, i, pad->button_pressed[i],
                           pad->button_value[i]);
    }
    for (int i = 0; i < SEVYN_GAMEPAD_AXES; i++) {
        bool changed = !old || fabs(old->axes[i] - pad->axes[i]) > 0.0001;
        if (changed && (pad->axes[i] != 0 || old) && events->axis)
            events->axis(userdata, pad, i, pad->axes[i]);
    }
}

void sevyn_gamepad_store_apply(SevynGamepadStore *store,
                               const SevynGamepadState *states, int n,
                               bool is_snapshot,
                               const SevynGamepadEvents *events,
                               void *userdata)
{
    /* Upserts first, removals last: a snapshot that swaps one pad
     * for another never transiently reports zero pads. */
    for (int i = 0; i < n; i++) {
        const SevynGamepadState *pad = &states[i];
        int at = store_find(store, pad);
        if (!pad->connected) {
            if (at >= 0) {
                SevynGamepadState gone = store->pads[at];
                memmove(&store->pads[at], &store->pads[at + 1],
                        (size_t)(store->count - at - 1) *
                            sizeof(store->pads[0]));
                store->count--;
                if (events && events->removed)
                    events->removed(userdata, &gone);
            }
            continue;
        }
        if (at < 0) {
            if (pad->partial ||
                store->count >= SEVYN_GAMEPAD_MAX_PADS)
                continue;   /* state for a pad we never saw connect */
            at = store->count++;
            store->pads[at] = *pad;
            if (events && events->added)
                events->added(userdata, pad);
            emit_changes(NULL, pad, events, userdata);
        } else {
            SevynGamepadState old = store->pads[at];
            SevynGamepadState merged = *pad;
            if (pad->partial) {
                /* Keep the identity the daemon gave at connect
                 * time; a state event only carries controls. */
                copy_str(merged.id, sizeof(merged.id), old.id);
                copy_str(merged.name, sizeof(merged.name), old.name);
                merged.has_rumble = old.has_rumble;
            }
            store->pads[at] = merged;
            emit_changes(&old, &merged, events, userdata);
        }
    }
    if (is_snapshot) {
        for (int i = store->count - 1; i >= 0; i--) {
            bool present = false;
            for (int j = 0; j < n; j++)
                if (states[j].connected &&
                    (strcmp(states[j].id, store->pads[i].id) == 0 ||
                     (states[j].index >= 0 &&
                      states[j].index == store->pads[i].index)))
                    present = true;
            if (!present) {
                SevynGamepadState gone = store->pads[i];
                memmove(&store->pads[i], &store->pads[i + 1],
                        (size_t)(store->count - i - 1) *
                            sizeof(store->pads[0]));
                store->count--;
                if (events && events->removed)
                    events->removed(userdata, &gone);
            }
        }
    }
}

void sevyn_gamepad_store_clear(SevynGamepadStore *store,
                               const SevynGamepadEvents *events,
                               void *userdata)
{
    sevyn_gamepad_store_apply(store, NULL, 0, true, events, userdata);
}

/* --- socket client ---------------------------------------------------- */

#define CLIENT_BUF_CAP (256 * 1024)

struct SevynGamepadClient {
    char *path;
    int fd;                         /* -1 when disconnected */
    char *buf;                      /* partial-line accumulation */
    size_t len;
    SevynGamepadStore store;
};

SevynGamepadClient *sevyn_gamepad_client_new(const char *path)
{
    SevynGamepadClient *client = calloc(1, sizeof(*client));
    if (!client)
        return NULL;
    if (!path || !*path)
        path = getenv("SEVYN_GAMEPAD_SOCK");
    if (!path || !*path)
        path = getenv("SEVYN_GAMEPAD_SOCKET");
    if (!path || !*path)
        path = SEVYN_GAMEPAD_DEFAULT_SOCKET;
    client->path = strdup(path);
    client->fd = -1;
    client->buf = malloc(CLIENT_BUF_CAP);
    if (!client->path || !client->buf) {
        sevyn_gamepad_client_free(client);
        return NULL;
    }
    return client;
}

void sevyn_gamepad_client_free(SevynGamepadClient *client)
{
    if (!client)
        return;
    if (client->fd >= 0)
        close(client->fd);
    free(client->buf);
    free(client->path);
    free(client);
}

const char *sevyn_gamepad_client_path(const SevynGamepadClient *client)
{
    return client ? client->path : "";
}

int sevyn_gamepad_client_fd(const SevynGamepadClient *client)
{
    return client ? client->fd : -1;
}

bool sevyn_gamepad_client_connected(const SevynGamepadClient *client)
{
    return client && client->fd >= 0;
}

static int connect_socket(const char *path)
{
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0)
        return -1;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path) >=
        (int)sizeof(addr.sun_path)) {
        close(fd);
        errno = ENAMETOOLONG;
        return -1;
    }
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        int saved = errno;
        close(fd);
        errno = saved;
        return -1;
    }
    return fd;
}

static bool send_all(int fd, const char *text, size_t len)
{
    while (len > 0) {
        ssize_t sent = send(fd, text, len, MSG_NOSIGNAL);
        if (sent < 0) {
            if (errno == EINTR)
                continue;
            return false;
        }
        text += sent;
        len -= (size_t)sent;
    }
    return true;
}

bool sevyn_gamepad_client_try_connect(SevynGamepadClient *client)
{
    if (!client)
        return false;
    if (client->fd >= 0)
        return true;
    int fd = connect_socket(client->path);
    if (fd < 0)
        return false;
    if (!send_all(fd, "WATCH\n", 6)) {
        close(fd);
        return false;
    }
    int flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    client->fd = fd;
    client->len = 0;
    return true;
}

static void client_disconnect(SevynGamepadClient *client,
                              const SevynGamepadEvents *events,
                              void *userdata)
{
    if (client->fd >= 0)
        close(client->fd);
    client->fd = -1;
    client->len = 0;
    /* The daemon going away means the pads are gone from the
     * page's point of view; never leave a phantom pad connected. */
    sevyn_gamepad_store_clear(&client->store, events, userdata);
}

bool sevyn_gamepad_client_readable(SevynGamepadClient *client,
                                   const SevynGamepadEvents *events,
                                   void *userdata)
{
    if (!client || client->fd < 0)
        return false;
    for (;;) {
        if (client->len >= CLIENT_BUF_CAP - 1) {
            /* A line longer than the cap is a broken daemon, not
             * a pad state; drop the connection and reconnect. */
            fprintf(stderr, "sevyn-webd gamepad: oversized daemon "
                            "message, reconnecting\n");
            client_disconnect(client, events, userdata);
            return false;
        }
        ssize_t got = recv(client->fd, client->buf + client->len,
                           CLIENT_BUF_CAP - 1 - client->len, 0);
        if (got < 0) {
            if (errno == EINTR)
                continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK)
                break;
            client_disconnect(client, events, userdata);
            return false;
        }
        if (got == 0) {
            client_disconnect(client, events, userdata);
            return false;
        }
        client->len += (size_t)got;
        client->buf[client->len] = '\0';

        char *start = client->buf;
        char *newline;
        while ((newline = strchr(start, '\n')) != NULL) {
            *newline = '\0';
            size_t line_len = strlen(start);
            if (line_len && start[line_len - 1] == '\r')
                start[line_len - 1] = '\0';
            if (*start) {
                SevynGamepadState states[SEVYN_GAMEPAD_MAX_PADS];
                int n = 0;
                bool snapshot = false;
                if (sevyn_gamepad_parse_message(
                        start, states, SEVYN_GAMEPAD_MAX_PADS,
                        &n, &snapshot))
                    sevyn_gamepad_store_apply(&client->store, states, n,
                                              snapshot, events, userdata);
            }
            start = newline + 1;
        }
        size_t rest = client->len - (size_t)(start - client->buf);
        memmove(client->buf, start, rest);
        client->len = rest;
        client->buf[client->len] = '\0';
    }
    return true;
}

bool sevyn_gamepad_client_rumble(SevynGamepadClient *client,
                                 int index, double strong,
                                 double weak, unsigned duration_ms)
{
    if (!client || index < 0)
        return false;
    char command[256];
    int len = snprintf(command, sizeof(command),
                       "RUMBLE %d %.3f %.3f %u\n", index,
                       clamp(strong, 0, 1), clamp(weak, 0, 1),
                       duration_ms);
    if (len < 0 || len >= (int)sizeof(command))
        return false;
    int fd = connect_socket(client->path);
    if (fd < 0)
        return false;
    bool ok = send_all(fd, command, (size_t)len);
    close(fd);
    return ok;
}
