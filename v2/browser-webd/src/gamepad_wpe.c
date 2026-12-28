/* Custom WPEGamepadManager + WPEGamepad fed by sevyn-gamepadd.
 * See gamepad_wpe.h for why the factory is installed on the
 * display class, and gamepad_client.h for the daemon contract.
 *
 * Lifecycle: WebKit creates the manager (via our vfunc) when a
 * page first monitors gamepads; the manager connects to the
 * daemon, WATCHes snapshots, and translates diffs into
 * add_device/remove_device + button/axis events. If the daemon is
 * absent the manager simply reports no pads and retries every
 * 2s — a tab must never fail because no controller daemon runs.
 * When the daemon dies, all pads are removed (no phantom pads).
 */
#define _GNU_SOURCE
#include "gamepad_wpe.h"
#include "gamepad_client.h"

#include <stdio.h>
#include <string.h>

/* The daemon speaks W3C standard-mapping indices; WPE's enums
 * follow the same mapping and WebKit casts them straight to
 * indices. If a future header reorders them, fail the build
 * loudly instead of silently remapping every button. */
_Static_assert(WPE_GAMEPAD_BUTTON_RIGHT_CLUSTER_BOTTOM == 0, "button order");
_Static_assert(WPE_GAMEPAD_BUTTON_LEFT_SHOULDER_FRONT == 4, "button order");
_Static_assert(WPE_GAMEPAD_BUTTON_LEFT_SHOULDER_BACK == 6, "button order");
_Static_assert(WPE_GAMEPAD_BUTTON_CENTER_CLUSTER_LEFT == 8, "button order");
_Static_assert(WPE_GAMEPAD_BUTTON_LEFT_THUMB == 10, "button order");
_Static_assert(WPE_GAMEPAD_BUTTON_LEFT_CLUSTER_TOP == 12, "button order");
_Static_assert(WPE_GAMEPAD_BUTTON_CENTER_CLUSTER_CENTER == 16, "button order");
_Static_assert(WPE_GAMEPAD_AXIS_LEFT_X == 0, "axis order");
_Static_assert(WPE_GAMEPAD_AXIS_RIGHT_Y == 3, "axis order");

#define RECONNECT_MS 2000

/* --- SevynGamepad: one daemon pad as a WPEGamepad ------------------ */

typedef struct _SevynGamepad SevynGamepad;
typedef struct _SevynGamepadManager SevynGamepadManager;

struct _SevynGamepad {
    WPEGamepad parent_instance;
    char *id;                       /* daemon id */
    SevynGamepadState state;        /* latest daemon state */
    gboolean monitoring;            /* WebKit asked for input */
    SevynGamepadManager *manager;   /* weak; cleared on finalize */
};
typedef struct {
    WPEGamepadClass parent_class;
} SevynGamepadClass;

static GType sevyn_gamepad_get_type(void);
G_DEFINE_TYPE(SevynGamepad, sevyn_gamepad, WPE_TYPE_GAMEPAD)

static void sevyn_gamepad_finalize(GObject *object)
{
    SevynGamepad *pad = (SevynGamepad *)object;
    g_clear_pointer(&pad->id, g_free);
    G_OBJECT_CLASS(sevyn_gamepad_parent_class)->finalize(object);
}

static void sevyn_gamepad_start_input_monitor(WPEGamepad *gamepad)
{
    SevynGamepad *pad = (SevynGamepad *)gamepad;
    pad->monitoring = TRUE;
    /* Replay current state: a button already held when the page
     * starts monitoring must read as held, not wait for the next
     * physical change. */
    for (int i = 0; i < SEVYN_GAMEPAD_BUTTONS; i++)
        if (pad->state.button_pressed[i])
            wpe_gamepad_button_event(gamepad, (WPEGamepadButton)i, TRUE);
    for (int i = 0; i < SEVYN_GAMEPAD_AXES; i++)
        if (pad->state.axes[i] != 0)
            wpe_gamepad_axis_event(gamepad, (WPEGamepadAxis)i,
                                   pad->state.axes[i]);
}

static void sevyn_gamepad_stop_input_monitor(WPEGamepad *gamepad)
{
    ((SevynGamepad *)gamepad)->monitoring = FALSE;
}

static gboolean sevyn_gamepad_has_rumble(WPEGamepad *gamepad)
{
    return ((SevynGamepad *)gamepad)->state.has_rumble;
}

static gboolean sevyn_gamepad_rumble(WPEGamepad *gamepad,
                                     gdouble strong, gdouble weak,
                                     guint duration_ms);

static void sevyn_gamepad_class_init(SevynGamepadClass *klass)
{
    G_OBJECT_CLASS(klass)->finalize = sevyn_gamepad_finalize;
    WPEGamepadClass *gamepad_class = (WPEGamepadClass *)klass;
    gamepad_class->start_input_monitor = sevyn_gamepad_start_input_monitor;
    gamepad_class->stop_input_monitor = sevyn_gamepad_stop_input_monitor;
    gamepad_class->has_rumble = sevyn_gamepad_has_rumble;
    gamepad_class->rumble = sevyn_gamepad_rumble;
}

static void sevyn_gamepad_init(SevynGamepad *pad)
{
    (void)pad;
}

/* --- SevynGamepadManager ------------------------------------------- */

struct _SevynGamepadManager {
    WPEGamepadManager parent_instance;
    SevynGamepadClient *client;
    GHashTable *pads;               /* daemon id -> SevynGamepad* (owned) */
    guint io_watch_id;
    guint reconnect_id;
    gboolean logged_unavailable;
};
typedef struct {
    WPEGamepadManagerClass parent_class;
} SevynGamepadManagerClass;

static GType sevyn_gamepad_manager_get_type(void);
G_DEFINE_TYPE(SevynGamepadManager, sevyn_gamepad_manager,
              WPE_TYPE_GAMEPAD_MANAGER)

static gboolean sevyn_gamepad_rumble(WPEGamepad *gamepad,
                                     gdouble strong, gdouble weak,
                                     guint duration_ms)
{
    SevynGamepad *pad = (SevynGamepad *)gamepad;
    if (!pad->manager || !pad->state.has_rumble)
        return FALSE;
    return sevyn_gamepad_client_rumble(pad->manager->client,
                                       pad->state.index,
                                       strong, weak, duration_ms);
}

/* Daemon events -> WPE. Analog trigger values cannot cross the
 * 2.54 API (button-event is digital; analog-button-event arrived
 * in 2.56), so triggers report pressed at the daemon's threshold
 * and value 0/1 in the page. Axes are full analog. */
static void on_pad_added(void *userdata, const SevynGamepadState *state)
{
    SevynGamepadManager *manager = userdata;
    /* WPEGamepad's name is a construct property in 2.54; check
     * for it instead of assuming, so a header/API change degrades
     * to an unnamed pad with a log line, not a GLib critical. */
    static gboolean name_checked, name_supported;
    if (!name_checked) {
        name_checked = TRUE;
        GObjectClass *klass = g_type_class_ref(sevyn_gamepad_get_type());
        name_supported =
            g_object_class_find_property(klass, "name") != NULL;
        g_type_class_unref(klass);
        if (!name_supported)
            fprintf(stderr, "sevyn-webd gamepad: WPEGamepad has no "
                            "\"name\" property; pads will be unnamed "
                            "(check WPE artifact headers)\n");
    }
    SevynGamepad *pad;
    if (name_supported)
        pad = g_object_new(sevyn_gamepad_get_type(),
                           "name", state->name, NULL);
    else
        pad = g_object_new(sevyn_gamepad_get_type(), NULL);
    pad->id = g_strdup(state->id);
    pad->state = *state;
    pad->manager = manager;
    g_hash_table_insert(manager->pads, g_strdup(state->id), pad);
    fprintf(stderr, "sevyn-webd gamepad: added %s (%s) rumble=%d\n",
            state->id, state->name, (int)state->has_rumble);
    wpe_gamepad_manager_add_device((WPEGamepadManager *)manager,
                                   (WPEGamepad *)pad);
}

static void on_pad_removed(void *userdata, const SevynGamepadState *state)
{
    SevynGamepadManager *manager = userdata;
    SevynGamepad *pad = g_hash_table_lookup(manager->pads, state->id);
    if (!pad)
        return;
    fprintf(stderr, "sevyn-webd gamepad: removed %s\n", state->id);
    wpe_gamepad_manager_remove_device((WPEGamepadManager *)manager,
                                      (WPEGamepad *)pad);
    pad->manager = NULL;
    g_hash_table_remove(manager->pads, state->id);   /* unrefs pad */
}

static SevynGamepad *lookup_pad(SevynGamepadManager *manager,
                                const SevynGamepadState *state)
{
    SevynGamepad *pad = g_hash_table_lookup(manager->pads, state->id);
    if (pad)
        pad->state = *state;        /* keep replay/rumble current */
    return pad;
}

static void on_pad_button(void *userdata, const SevynGamepadState *state,
                          int button, bool pressed, double value)
{
    (void)value;                    /* 2.54 button-event is digital */
    SevynGamepad *pad = lookup_pad(userdata, state);
    if (pad && pad->monitoring)
        wpe_gamepad_button_event((WPEGamepad *)pad,
                                 (WPEGamepadButton)button, pressed);
}

static void on_pad_axis(void *userdata, const SevynGamepadState *state,
                        int axis, double value)
{
    SevynGamepad *pad = lookup_pad(userdata, state);
    if (pad && pad->monitoring)
        wpe_gamepad_axis_event((WPEGamepad *)pad,
                               (WPEGamepadAxis)axis, value);
}

static const SevynGamepadEvents MANAGER_EVENTS = {
    .added = on_pad_added,
    .removed = on_pad_removed,
    .button = on_pad_button,
    .axis = on_pad_axis,
};

static gboolean manager_try_connect(SevynGamepadManager *manager);
static gboolean on_reconnect_timer(gpointer userdata)
{
    SevynGamepadManager *manager = userdata;
    manager->reconnect_id = 0;
    manager_try_connect(manager);
    return G_SOURCE_REMOVE;
}

static void manager_schedule_reconnect(SevynGamepadManager *manager)
{
    if (!manager->reconnect_id)
        manager->reconnect_id =
            g_timeout_add(RECONNECT_MS, on_reconnect_timer, manager);
}

static gboolean on_daemon_readable(GIOChannel *channel,
                                   GIOCondition condition,
                                   gpointer userdata)
{
    (void)channel;
    SevynGamepadManager *manager = userdata;
    if ((condition & (G_IO_HUP | G_IO_ERR)) ||
        !sevyn_gamepad_client_readable(manager->client, &MANAGER_EVENTS,
                                       manager)) {
        fprintf(stderr, "sevyn-webd gamepad: daemon connection lost, "
                        "retrying\n");
        manager->io_watch_id = 0;
        manager_schedule_reconnect(manager);
        return G_SOURCE_REMOVE;
    }
    return G_SOURCE_CONTINUE;
}

static gboolean manager_try_connect(SevynGamepadManager *manager)
{
    if (sevyn_gamepad_client_connected(manager->client))
        return TRUE;
    if (!sevyn_gamepad_client_try_connect(manager->client)) {
        if (!manager->logged_unavailable) {
            manager->logged_unavailable = TRUE;
            fprintf(stderr,
                    "sevyn-webd gamepad: sevyn-gamepadd not reachable "
                    "at %s; pages see no gamepads until it runs\n",
                    sevyn_gamepad_client_path(manager->client));
        }
        manager_schedule_reconnect(manager);
        return FALSE;
    }
    manager->logged_unavailable = FALSE;
    fprintf(stderr, "sevyn-webd gamepad: connected to sevyn-gamepadd "
                    "at %s\n",
            sevyn_gamepad_client_path(manager->client));
    GIOChannel *channel =
        g_io_channel_unix_new(sevyn_gamepad_client_fd(manager->client));
    manager->io_watch_id = g_io_add_watch(
        channel, G_IO_IN | G_IO_HUP | G_IO_ERR, on_daemon_readable,
        manager);
    g_io_channel_unref(channel);
    return TRUE;
}

static void sevyn_gamepad_manager_finalize(GObject *object)
{
    SevynGamepadManager *manager = (SevynGamepadManager *)object;
    if (manager->io_watch_id)
        g_source_remove(manager->io_watch_id);
    if (manager->reconnect_id)
        g_source_remove(manager->reconnect_id);
    /* Pads may outlive the manager (WebKit holds refs); cut their
     * back-pointer before the client goes away. */
    GHashTableIter iter;
    gpointer value;
    g_hash_table_iter_init(&iter, manager->pads);
    while (g_hash_table_iter_next(&iter, NULL, &value))
        ((SevynGamepad *)value)->manager = NULL;
    g_hash_table_unref(manager->pads);
    sevyn_gamepad_client_free(manager->client);
    G_OBJECT_CLASS(sevyn_gamepad_manager_parent_class)->finalize(object);
}

static void sevyn_gamepad_manager_class_init(SevynGamepadManagerClass *klass)
{
    G_OBJECT_CLASS(klass)->finalize = sevyn_gamepad_manager_finalize;
}

static void sevyn_gamepad_manager_init(SevynGamepadManager *manager)
{
    manager->client = sevyn_gamepad_client_new(NULL);
    manager->pads = g_hash_table_new_full(g_str_hash, g_str_equal,
                                          g_free, g_object_unref);
    manager_try_connect(manager);
}

/* --- install --------------------------------------------------------- */

static WPEGamepadManager *create_sevyn_gamepad_manager(WPEDisplay *display)
{
    (void)display;
    return g_object_new(sevyn_gamepad_manager_get_type(), NULL);
}

void sevyn_gamepad_install(WPEDisplay *display)
{
    if (!display)
        return;
    WPEDisplayClass *klass = (WPEDisplayClass *)G_OBJECT_GET_CLASS(display);
    if (klass->create_gamepad_manager == create_sevyn_gamepad_manager)
        return;
    if (klass->create_gamepad_manager)
        fprintf(stderr,
                "sevyn-webd gamepad: display already provides a "
                "gamepad manager; replacing it with the "
                "sevyn-gamepadd one (no evdev in the tab process)\n");
    klass->create_gamepad_manager = create_sevyn_gamepad_manager;
    fprintf(stderr,
            "sevyn-webd gamepad: custom WPEGamepadManager installed "
            "(sevyn-gamepadd socket, no evdev)\n");
}
