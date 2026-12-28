/* Runtime test for src/gamepad_wpe.c against fake WPE base types.
 *
 * The stub headers declare the WPE 2.54 gamepad/display API; this
 * file implements just those symbols as plain GObject types that
 * record what the glue does (add/remove device, button/axis
 * events), then drives the real glue with a fake sevyn-gamepadd
 * socket. It proves subclassing, the create_gamepad_manager
 * install on a display class, daemon->WPE translation, input
 * monitor replay and rumble without a WPE install. It does NOT
 * prove the real artifact's headers/flags — see README "Gamepads"
 * for the ENABLE_GAMEPAD check that still has to happen there.
 */
#define _GNU_SOURCE
#include "gamepad_wpe.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

static int failures;
#define CHECK(cond, name) do { \
    if (!(cond)) { printf("FAIL %s (line %d)\n", name, __LINE__); failures++; } \
} while (0)

/* --- fake WPE base types (stub-header symbols) ----------------------- */

typedef struct { WPEDisplay parent_instance; } FakeDisplay;
typedef struct { WPEDisplayClass parent_class; } FakeDisplayClass;
static GType fake_display_get_type(void);
G_DEFINE_TYPE(FakeDisplay, fake_display, WPE_TYPE_DISPLAY)
static void fake_display_class_init(FakeDisplayClass *klass) { (void)klass; }
static void fake_display_init(FakeDisplay *self) { (void)self; }

G_DEFINE_ABSTRACT_TYPE(WPEDisplay, wpe_display, G_TYPE_OBJECT)
static void wpe_display_class_init(WPEDisplayClass *klass) { (void)klass; }
static void wpe_display_init(WPEDisplay *self) { (void)self; }

WPEGamepadManager *wpe_display_create_gamepad_manager(WPEDisplay *display)
{
    WPEDisplayClass *klass = (WPEDisplayClass *)G_OBJECT_GET_CLASS(display);
    return klass->create_gamepad_manager
               ? klass->create_gamepad_manager(display)
               : NULL;
}

/* WPEGamepad with the 2.54 construct "name" property. */
enum { PROP_NAME = 1 };
typedef struct _WPEGamepadPrivate {
    char *name;
} WPEGamepadPrivate;

G_DEFINE_ABSTRACT_TYPE_WITH_PRIVATE(WPEGamepad, wpe_gamepad, G_TYPE_OBJECT)

static void wpe_gamepad_set_property(GObject *object, guint prop,
                                     const GValue *value, GParamSpec *pspec)
{
    WPEGamepadPrivate *priv =
        wpe_gamepad_get_instance_private((WPEGamepad *)object);
    if (prop == PROP_NAME) {
        g_free(priv->name);
        priv->name = g_value_dup_string(value);
    } else {
        G_OBJECT_WARN_INVALID_PROPERTY_ID(object, prop, pspec);
    }
}
static void wpe_gamepad_get_property(GObject *object, guint prop,
                                     GValue *value, GParamSpec *pspec)
{
    WPEGamepadPrivate *priv =
        wpe_gamepad_get_instance_private((WPEGamepad *)object);
    if (prop == PROP_NAME)
        g_value_set_string(value, priv->name);
    else
        G_OBJECT_WARN_INVALID_PROPERTY_ID(object, prop, pspec);
}
static void wpe_gamepad_finalize(GObject *object)
{
    WPEGamepadPrivate *priv =
        wpe_gamepad_get_instance_private((WPEGamepad *)object);
    g_clear_pointer(&priv->name, g_free);
    G_OBJECT_CLASS(wpe_gamepad_parent_class)->finalize(object);
}
static void wpe_gamepad_class_init(WPEGamepadClass *klass)
{
    GObjectClass *object_class = G_OBJECT_CLASS(klass);
    object_class->set_property = wpe_gamepad_set_property;
    object_class->get_property = wpe_gamepad_get_property;
    object_class->finalize = wpe_gamepad_finalize;
    g_object_class_install_property(
        object_class, PROP_NAME,
        g_param_spec_string("name", "Name", "Gamepad name", NULL,
                            G_PARAM_READWRITE | G_PARAM_CONSTRUCT_ONLY));
}
static void wpe_gamepad_init(WPEGamepad *self) { (void)self; }

const char *wpe_gamepad_get_name(WPEGamepad *gamepad)
{
    WPEGamepadPrivate *priv = wpe_gamepad_get_instance_private(gamepad);
    return priv->name;
}
void wpe_gamepad_start_input_monitor(WPEGamepad *gamepad)
{
    WPEGamepadClass *klass = (WPEGamepadClass *)G_OBJECT_GET_CLASS(gamepad);
    if (klass->start_input_monitor)
        klass->start_input_monitor(gamepad);
}
void wpe_gamepad_stop_input_monitor(WPEGamepad *gamepad)
{
    WPEGamepadClass *klass = (WPEGamepadClass *)G_OBJECT_GET_CLASS(gamepad);
    if (klass->stop_input_monitor)
        klass->stop_input_monitor(gamepad);
}
gboolean wpe_gamepad_has_rumble(WPEGamepad *gamepad)
{
    WPEGamepadClass *klass = (WPEGamepadClass *)G_OBJECT_GET_CLASS(gamepad);
    return klass->has_rumble && klass->has_rumble(gamepad);
}
gboolean wpe_gamepad_rumble(WPEGamepad *gamepad, gdouble strong,
                            gdouble weak, guint duration_ms)
{
    WPEGamepadClass *klass = (WPEGamepadClass *)G_OBJECT_GET_CLASS(gamepad);
    return klass->rumble &&
           klass->rumble(gamepad, strong, weak, duration_ms);
}

static int recorded_buttons, recorded_axes;
static int last_button;
static gboolean last_pressed;
static double last_axis;
void wpe_gamepad_button_event(WPEGamepad *gamepad, WPEGamepadButton button,
                              gboolean is_pressed)
{
    (void)gamepad;
    recorded_buttons++;
    last_button = button;
    last_pressed = is_pressed;
}
void wpe_gamepad_axis_event(WPEGamepad *gamepad, WPEGamepadAxis axis,
                            gdouble value)
{
    (void)gamepad;
    (void)axis;
    recorded_axes++;
    last_axis = value;
}

G_DEFINE_ABSTRACT_TYPE(WPEGamepadManager, wpe_gamepad_manager, G_TYPE_OBJECT)
static void wpe_gamepad_manager_class_init(WPEGamepadManagerClass *klass)
{ (void)klass; }
static void wpe_gamepad_manager_init(WPEGamepadManager *self) { (void)self; }

static GList *manager_devices;      /* borrowed refs, test-owned */
void wpe_gamepad_manager_add_device(WPEGamepadManager *manager,
                                    WPEGamepad *gamepad)
{
    (void)manager;
    manager_devices = g_list_append(manager_devices, gamepad);
}
void wpe_gamepad_manager_remove_device(WPEGamepadManager *manager,
                                       WPEGamepad *gamepad)
{
    (void)manager;
    manager_devices = g_list_remove(manager_devices, gamepad);
}
WPEGamepad **wpe_gamepad_manager_list_devices(WPEGamepadManager *manager,
                                              gsize *n_devices)
{
    (void)manager;
    *n_devices = g_list_length(manager_devices);
    return NULL;
}

/* --- fake sevyn-gamepadd ---------------------------------------------- */

static pid_t start_fake_daemon(const char *path, const char *rumble_path)
{
    int listener = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un addr = {0};
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path);
    if (listener < 0 ||
        bind(listener, (struct sockaddr *)&addr, sizeof(addr)) != 0 ||
        listen(listener, 4) != 0)
        return -1;
    pid_t child = fork();
    if (child == 0) {
        int conn = accept(listener, NULL, NULL);
        char buf[256] = {0};
        if (conn < 0 || read(conn, buf, sizeof(buf) - 1) <= 0 ||
            strncmp(buf, "WATCH\n", 6) != 0)
            _exit(2);
        const char *snap1 =
            "{\"ok\":true,\"type\":\"watch\",\"pads\":[{\"index\":0,"
            "\"id\":\"045e:0b13 Fake Xbox Pad\","
            "\"name\":\"Fake Xbox Pad\",\"connected\":true,"
            "\"buttons\":17,\"axes\":4,\"rumble\":true,"
            "\"button_values\":[1],\"button_pressed\":[true],"
            "\"axis_values\":[0.25,0,0,0]}]}\n";
        if (write(conn, snap1, strlen(snap1)) < 0)
            _exit(3);
        /* Second connection is the rumble channel; then push a
         * release + disconnect snapshot on the watch stream. */
        int rumble = accept(listener, NULL, NULL);
        memset(buf, 0, sizeof(buf));
        ssize_t got = rumble >= 0 ? read(rumble, buf, sizeof(buf) - 1) : -1;
        FILE *f = fopen(rumble_path, "w");
        if (f && got > 0)
            fwrite(buf, 1, (size_t)got, f);
        if (f)
            fclose(f);
        const char *snap2 =
            "{\"type\":\"state\",\"index\":0,"
            "\"buttons\":[0],\"pressed\":[false],"
            "\"axes\":[0,0,0,0]}\n"
            "{\"type\":\"disconnected\",\"index\":0}\n";
        if (write(conn, snap2, strlen(snap2)) < 0)
            _exit(4);
        /* Keep the watch open until the parent is done reading. */
        sleep(2);
        _exit(got > 0 ? 0 : 5);
    }
    close(listener);
    return child;
}

static void pump_until(int *counter, int target)
{
    for (int i = 0; i < 400 && *counter < target; i++)
        g_main_context_iteration(NULL, FALSE), g_usleep(5000);
}

int main(void)
{
    char dir[] = "/tmp/sevyn-webd-test-gamepad-wpe-XXXXXX";
    CHECK(mkdtemp(dir) != NULL, "tmpdir");
    char path[100], rumble_path[256];
    snprintf(path, sizeof(path), "%s/gamepad.sock", dir);
    snprintf(rumble_path, sizeof(rumble_path), "%s/rumble.txt", dir);
    setenv("SEVYN_GAMEPAD_SOCK", path, 1);

    pid_t daemon = start_fake_daemon(path, rumble_path);
    CHECK(daemon > 0, "fake daemon started");

    /* Install on a display whose class starts with no manager
     * vfunc (the headless situation), then create the manager the
     * way WebKit does. */
    WPEDisplay *display = g_object_new(fake_display_get_type(), NULL);
    CHECK(wpe_display_create_gamepad_manager(display) == NULL,
          "no manager before install");
    sevyn_gamepad_install(display);
    sevyn_gamepad_install(display);   /* idempotent */
    WPEGamepadManager *manager = wpe_display_create_gamepad_manager(display);
    CHECK(manager != NULL, "manager created via installed vfunc");

    for (int i = 0; i < 400 && !manager_devices; i++)
        g_main_context_iteration(NULL, FALSE), g_usleep(5000);
    CHECK(g_list_length(manager_devices) == 1, "pad added to manager");
    WPEGamepad *pad = manager_devices ? manager_devices->data : NULL;
    CHECK(pad && strcmp(wpe_gamepad_get_name(pad), "Fake Xbox Pad") == 0,
          "pad name reaches WPEGamepad");
    CHECK(pad && wpe_gamepad_has_rumble(pad), "pad reports rumble");

    /* Events before monitoring are held in state, then replayed. */
    CHECK(recorded_buttons == 0, "no button events before monitor");
    if (pad)
        wpe_gamepad_start_input_monitor(pad);
    CHECK(recorded_buttons == 1 && last_button == 0 && last_pressed,
          "held button replayed on monitor start");
    CHECK(recorded_axes == 1 && last_axis == 0.25,
          "axis replayed on monitor start");

    /* Rumble goes back to the daemon; the fake then pushes a
     * release and a disconnect snapshot. */
    CHECK(pad && wpe_gamepad_rumble(pad, 1.0, 0.5, 200),
          "rumble forwarded to daemon");
    pump_until(&recorded_buttons, 2);
    CHECK(recorded_buttons == 2 && !last_pressed,
          "button release delivered while monitoring");
    for (int i = 0; i < 400 && manager_devices; i++)
        g_main_context_iteration(NULL, FALSE), g_usleep(5000);
    CHECK(manager_devices == NULL, "pad removed on empty snapshot");

    int status = 0;
    waitpid(daemon, &status, 0);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0,
          "fake daemon saw WATCH + RUMBLE");
    FILE *f = fopen(rumble_path, "r");
    char recorded[256] = {0};
    if (f) {
        size_t got = fread(recorded, 1, sizeof(recorded) - 1, f);
        recorded[got] = '\0';
        fclose(f);
    }
    CHECK(strcmp(recorded, "RUMBLE 0 1.000 0.500 200\n") == 0,
          "rumble wire format");

    g_object_unref(manager);
    g_object_unref(display);
    if (failures) {
        printf("test-gamepad-wpe: %d FAILURES\n", failures);
        return 1;
    }
    printf("test-gamepad-wpe: all passed\n");
    return 0;
}
