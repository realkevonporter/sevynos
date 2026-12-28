/* sevyn-gamepadd client: the Browser's only gamepad source.
 *
 * sevyn-web (tab process) must never open /dev/input/event*: the
 * input group is a keylogger surface inside the browser sandbox.
 * Instead sevyn-gamepadd owns evdev, standardizes every pad to the
 * W3C standard mapping (17 buttons / 4 axes), and serves it on a
 * unix socket. This client is WPE-free so the protocol parsing and
 * state diffing unit-test without WebKit; src/gamepad_wpe.c turns
 * the events below into a real WPEGamepadManager/WPEGamepad pair,
 * which is what makes navigator.getGamepads() real. There is no
 * JS injection anywhere in this path.
 *
 * Daemon contract (v2/services/gamepadd.c, the source of truth):
 *   socket: /run/sevyn-gamepad.sock (stream), overridable for tests
 *           via $SEVYN_GAMEPAD_SOCK (daemon's name) or
 *           $SEVYN_GAMEPAD_SOCKET.
 *   commands are newline-terminated text, replies newline-
 *   terminated JSON, one object per line:
 *     LIST       -> {"ok":true,"pads":[<pad>,...]}
 *     STATE <i>  -> {"ok":true,"pad":<pad+state>}
 *     WATCH      -> {"ok":true,"type":"watch","pads":[<pad+state>,...]}
 *                   then event lines:
 *                   {"type":"connected","pad":<pad+state>}
 *                   {"type":"disconnected","index":N}
 *                   {"type":"state","index":N,"buttons":[17 values],
 *                    "pressed":[17 bools],"axes":[4 values]}
 *     RUMBLE <index> <strong 0..1> <weak 0..1> <duration-ms>
 *                -> {"ok":true,...} (sent on its own connection)
 *   <pad>: {"index":N,"id":"vvvv:pppp name","name":"...","path":...,
 *           "connected":true,"mapping":"standard","buttons":17,
 *           "axes":4,"rumble":bool,"battery":{...}|null} and, with
 *           state, "button_values":[17],"button_pressed":[17],
 *           "axis_values":[4]. Button/axis order is the W3C
 *           standard mapping, already deadzoned by the daemon.
 *   Indexes are stable while a pad stays connected.
 *
 * The parser also tolerates obvious shape variants ({"gamepads":..},
 * bare arrays, {pressed,value} button objects) so a daemon-side
 * shape tweak degrades to still-working instead of silently
 * dropping every pad; the shape above is the contract.
 */
#ifndef SEVYN_WEBD_GAMEPAD_CLIENT_H
#define SEVYN_WEBD_GAMEPAD_CLIENT_H

#include <stdbool.h>

#define SEVYN_GAMEPAD_BUTTONS 17
#define SEVYN_GAMEPAD_AXES 4
#define SEVYN_GAMEPAD_MAX_PADS 16 /* matches gamepadd MAX_PADS */
#define SEVYN_GAMEPAD_DEFAULT_SOCKET "/run/sevyn-gamepad.sock"

typedef struct {
    char id[128];          /* stable daemon id, never empty */
    char name[256];        /* human name -> Gamepad.id in the page */
    int index;             /* daemon index, -1 if not reported */
    bool connected;
    bool has_rumble;
    bool partial;          /* index-only update: keep stored identity */
    double button_value[SEVYN_GAMEPAD_BUTTONS];   /* 0..1, clamped */
    bool button_pressed[SEVYN_GAMEPAD_BUTTONS];
    double axes[SEVYN_GAMEPAD_AXES];              /* -1..1, clamped */
} SevynGamepadState;

/* Parse one daemon JSON line into pad states. Returns false when
 * the line carries no gamepad data (acks, garbage). *is_snapshot
 * is true for list/state shapes (absence means disconnected) and
 * false for single-pad updates. An empty snapshot is valid and
 * returns true with *n_out == 0. */
bool sevyn_gamepad_parse_message(const char *text,
                                 SevynGamepadState *out, int max,
                                 int *n_out, bool *is_snapshot);

typedef struct {
    void (*added)(void *userdata, const SevynGamepadState *pad);
    void (*removed)(void *userdata, const SevynGamepadState *pad);
    void (*button)(void *userdata, const SevynGamepadState *pad,
                   int button, bool pressed, double value);
    void (*axis)(void *userdata, const SevynGamepadState *pad,
                 int axis, double value);
} SevynGamepadEvents;

/* Diffing store: apply parsed states, emit added/removed/button/
 * axis callbacks for what actually changed. */
typedef struct {
    SevynGamepadState pads[SEVYN_GAMEPAD_MAX_PADS];
    int count;
} SevynGamepadStore;

void sevyn_gamepad_store_apply(SevynGamepadStore *store,
                               const SevynGamepadState *states, int n,
                               bool is_snapshot,
                               const SevynGamepadEvents *events,
                               void *userdata);
/* Daemon connection lost: every pad is removed. */
void sevyn_gamepad_store_clear(SevynGamepadStore *store,
                               const SevynGamepadEvents *events,
                               void *userdata);

typedef struct SevynGamepadClient SevynGamepadClient;

/* path NULL -> $SEVYN_GAMEPAD_SOCK / $SEVYN_GAMEPAD_SOCKET, else default. */
SevynGamepadClient *sevyn_gamepad_client_new(const char *path);
void sevyn_gamepad_client_free(SevynGamepadClient *client);
const char *sevyn_gamepad_client_path(const SevynGamepadClient *client);

/* Connect (non-blocking) and send WATCH. False when the daemon is
 * not there yet; caller retries on a timer. A missing daemon is a
 * normal state (no controller support running), never fatal. */
bool sevyn_gamepad_client_try_connect(SevynGamepadClient *client);
int sevyn_gamepad_client_fd(const SevynGamepadClient *client); /* -1: down */
bool sevyn_gamepad_client_connected(const SevynGamepadClient *client);

/* Drain available input, applying snapshots to the store and
 * firing events. Returns false on EOF/error: the connection is
 * closed, all pads have been reported removed, and the caller
 * should schedule a reconnect. */
bool sevyn_gamepad_client_readable(SevynGamepadClient *client,
                                   const SevynGamepadEvents *events,
                                   void *userdata);

/* Fire-and-forget rumble on a short-lived second connection, so a
 * RUMBLE ack can never interleave with the WATCH stream. False
 * when the daemon is unreachable. Magnitudes clamp to 0..1. */
bool sevyn_gamepad_client_rumble(SevynGamepadClient *client,
                                 int index, double strong,
                                 double weak, unsigned duration_ms);

#endif
