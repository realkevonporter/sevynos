/* STUB header for local syntax checking only — NOT the real
 * WPEPlatform API header. Signatures mirror the WPE 2.54 reference
 * (wpewebkit.org/reference/2.54.x/wpe-platform-2.0) for the subset
 * sevyn-webd uses. The real build uses the installed prefix
 * (/usr/share/sevyn/wpe) and never this directory; see Makefile.
 * If a signature here disagrees with the installed headers, the
 * installed headers win and this file gets fixed. */
#ifndef STUB_WPE_PLATFORM_H
#define STUB_WPE_PLATFORM_H

#include <gio/gio.h>
#include <glib-object.h>

G_BEGIN_DECLS

typedef struct _WPEDisplay WPEDisplay;
typedef struct _WPEToplevel WPEToplevel;
typedef struct _WPEView WPEView;
typedef struct _WPEBuffer WPEBuffer;
typedef struct _WPEBufferDMABuf WPEBufferDMABuf;
typedef struct _WPEBufferSHM WPEBufferSHM;
typedef struct _WPEEvent WPEEvent;
typedef struct _WPEGamepad WPEGamepad;
typedef struct _WPEGamepadManager WPEGamepadManager;
typedef struct _WPEKeymap WPEKeymap;
typedef struct _WPEClipboard WPEClipboard;
typedef struct _WPEBufferFormats WPEBufferFormats;
typedef struct _WPEScreen WPEScreen;
typedef struct _WPEDRMDevice WPEDRMDevice;
typedef struct _WPEInputMethodContext WPEInputMethodContext;

#define WPE_TYPE_DISPLAY (wpe_display_get_type())
#define WPE_TYPE_VIEW (wpe_view_get_type())
#define WPE_TYPE_GAMEPAD (wpe_gamepad_get_type())
#define WPE_TYPE_GAMEPAD_MANAGER (wpe_gamepad_manager_get_type())
#define WPE_IS_BUFFER_DMA_BUF(obj) (wpe_buffer_dma_buf_get_type() != 0 && G_TYPE_CHECK_INSTANCE_TYPE((obj), wpe_buffer_dma_buf_get_type()))
#define WPE_BUFFER_DMA_BUF(obj) ((WPEBufferDMABuf *)(obj))
#define WPE_IS_BUFFER_SHM(obj) (wpe_buffer_shm_get_type() != 0 && G_TYPE_CHECK_INSTANCE_TYPE((obj), wpe_buffer_shm_get_type()))
#define WPE_BUFFER_SHM(obj) ((WPEBufferSHM *)(obj))

GType wpe_display_get_type(void);
GType wpe_view_get_type(void);
GType wpe_buffer_dma_buf_get_type(void);
GType wpe_buffer_shm_get_type(void);
GType wpe_gamepad_get_type(void);
GType wpe_gamepad_manager_get_type(void);

/* Instance/class layouts mirror the real 2.54 header for the
 * classes sevyn-webd subclasses or installs a vfunc on
 * (src/gamepad_wpe.c). Only the vfunc slots up to
 * create_gamepad_manager are named; the real header wins. */
struct _WPEDisplay {
    GObject parent_instance;
    gpointer priv;
};
typedef struct {
    GObjectClass parent_class;
    gboolean (*connect)(WPEDisplay *display, GError **error);
    WPEView *(*create_view)(WPEDisplay *display);
    gpointer (*get_egl_display)(WPEDisplay *display, GError **error);
    WPEKeymap *(*get_keymap)(WPEDisplay *display);
    WPEClipboard *(*get_clipboard)(WPEDisplay *display);
    WPEBufferFormats *(*get_preferred_buffer_formats)(WPEDisplay *display);
    guint (*get_n_screens)(WPEDisplay *display);
    WPEScreen *(*get_screen)(WPEDisplay *display, guint index);
    WPEDRMDevice *(*get_drm_device)(WPEDisplay *display);
    gboolean (*use_explicit_sync)(WPEDisplay *display);
    WPEInputMethodContext *(*create_input_method_context)(WPEDisplay *display,
                                                          WPEView *view);
    WPEToplevel *(*create_toplevel)(WPEDisplay *display, guint max_views);
    WPEGamepadManager *(*create_gamepad_manager)(WPEDisplay *display);
    gpointer padding[32];
} WPEDisplayClass;

gboolean wpe_display_connect(WPEDisplay *display, GError **error);
/* Calls the display class's create_gamepad_manager vfunc; when the
 * display provides none, falls back to a libmanette manager if
 * WebKit was built with ENABLE_MANETTE, else returns NULL.
 * sevyn-webd installs its own vfunc (gamepad_wpe.c) so the
 * libmanette/evdev path is never taken. */
WPEGamepadManager *wpe_display_create_gamepad_manager(WPEDisplay *display);

/* --- gamepad (WPE 2.54, W3C standard mapping order) --- */
typedef enum {
    WPE_GAMEPAD_BUTTON_RIGHT_CLUSTER_BOTTOM = 0,
    WPE_GAMEPAD_BUTTON_RIGHT_CLUSTER_RIGHT = 1,
    WPE_GAMEPAD_BUTTON_RIGHT_CLUSTER_LEFT = 2,
    WPE_GAMEPAD_BUTTON_RIGHT_CLUSTER_TOP = 3,
    WPE_GAMEPAD_BUTTON_LEFT_SHOULDER_FRONT = 4,
    WPE_GAMEPAD_BUTTON_RIGHT_SHOULDER_FRONT = 5,
    WPE_GAMEPAD_BUTTON_LEFT_SHOULDER_BACK = 6,
    WPE_GAMEPAD_BUTTON_RIGHT_SHOULDER_BACK = 7,
    WPE_GAMEPAD_BUTTON_CENTER_CLUSTER_LEFT = 8,
    WPE_GAMEPAD_BUTTON_CENTER_CLUSTER_RIGHT = 9,
    WPE_GAMEPAD_BUTTON_LEFT_THUMB = 10,
    WPE_GAMEPAD_BUTTON_RIGHT_THUMB = 11,
    WPE_GAMEPAD_BUTTON_LEFT_CLUSTER_TOP = 12,
    WPE_GAMEPAD_BUTTON_LEFT_CLUSTER_BOTTOM = 13,
    WPE_GAMEPAD_BUTTON_LEFT_CLUSTER_LEFT = 14,
    WPE_GAMEPAD_BUTTON_LEFT_CLUSTER_RIGHT = 15,
    WPE_GAMEPAD_BUTTON_CENTER_CLUSTER_CENTER = 16
} WPEGamepadButton;

typedef enum {
    WPE_GAMEPAD_AXIS_LEFT_X = 0,
    WPE_GAMEPAD_AXIS_LEFT_Y = 1,
    WPE_GAMEPAD_AXIS_RIGHT_X = 2,
    WPE_GAMEPAD_AXIS_RIGHT_Y = 3
} WPEGamepadAxis;

struct _WPEGamepad {
    GObject parent_instance;
    gpointer priv;
};
typedef struct {
    GObjectClass parent_class;
    void (*start_input_monitor)(WPEGamepad *gamepad);
    void (*stop_input_monitor)(WPEGamepad *gamepad);
    gboolean (*has_rumble)(WPEGamepad *gamepad);
    gboolean (*rumble)(WPEGamepad *gamepad, gdouble strong_magnitude,
                       gdouble weak_magnitude, guint duration_ms);
    gpointer padding[8];
} WPEGamepadClass;

struct _WPEGamepadManager {
    GObject parent_instance;
    gpointer priv;
};
typedef struct {
    GObjectClass parent_class;
    gpointer padding[8];
} WPEGamepadManagerClass;

const char *wpe_gamepad_get_name(WPEGamepad *gamepad);
void wpe_gamepad_button_event(WPEGamepad *gamepad, WPEGamepadButton button,
                              gboolean is_pressed);
void wpe_gamepad_axis_event(WPEGamepad *gamepad, WPEGamepadAxis axis,
                            gdouble value);
void wpe_gamepad_start_input_monitor(WPEGamepad *gamepad);
void wpe_gamepad_stop_input_monitor(WPEGamepad *gamepad);
gboolean wpe_gamepad_has_rumble(WPEGamepad *gamepad);
gboolean wpe_gamepad_rumble(WPEGamepad *gamepad, gdouble strong_magnitude,
                            gdouble weak_magnitude, guint duration_ms);

void wpe_gamepad_manager_add_device(WPEGamepadManager *manager,
                                    WPEGamepad *gamepad);
void wpe_gamepad_manager_remove_device(WPEGamepadManager *manager,
                                       WPEGamepad *gamepad);
WPEGamepad **wpe_gamepad_manager_list_devices(WPEGamepadManager *manager,
                                              gsize *n_devices);

WPEToplevel *wpe_view_get_toplevel(WPEView *view);
void wpe_toplevel_resize(WPEToplevel *toplevel, int width, int height);
void wpe_toplevel_scale_changed(WPEToplevel *toplevel, double scale);
void wpe_view_resized(WPEView *view, int width, int height);
void wpe_view_set_visible(WPEView *view, gboolean visible);
gboolean wpe_view_get_mapped(WPEView *view);
void wpe_view_focus_in(WPEView *view);
void wpe_view_focus_out(WPEView *view);
void wpe_view_event(WPEView *view, WPEEvent *event);
void wpe_view_buffer_released(WPEView *view, WPEBuffer *buffer);
void wpe_view_buffer_rendered(WPEView *view, WPEBuffer *buffer);

int wpe_buffer_get_width(WPEBuffer *buffer);
/* Rows unpadded (width * 4); returned GBytes owned by buffer. */
GBytes *wpe_buffer_import_to_pixels(WPEBuffer *buffer, GError **error);
int wpe_buffer_get_height(WPEBuffer *buffer);
guint32 wpe_buffer_dma_buf_get_format(WPEBufferDMABuf *buffer);
guint wpe_buffer_dma_buf_get_n_planes(WPEBufferDMABuf *buffer);
int wpe_buffer_dma_buf_get_fd(WPEBufferDMABuf *buffer, guint plane);
guint32 wpe_buffer_dma_buf_get_stride(WPEBufferDMABuf *buffer, guint plane);
guint32 wpe_buffer_dma_buf_get_offset(WPEBufferDMABuf *buffer, guint plane);
guint64 wpe_buffer_dma_buf_get_modifier(WPEBufferDMABuf *buffer);

/* Real WPE 2.54: BufferSHM's only supported format. */
typedef enum {
    WPE_PIXEL_FORMAT_ARGB8888
} WPEPixelFormat;

GBytes *wpe_buffer_shm_get_data(WPEBufferSHM *buffer);
guint32 wpe_buffer_shm_get_stride(WPEBufferSHM *buffer);
WPEPixelFormat wpe_buffer_shm_get_format(WPEBufferSHM *buffer);

typedef enum {
    WPE_EVENT_NONE = 0,
    WPE_EVENT_POINTER_DOWN = 1,
    WPE_EVENT_POINTER_UP = 2,
    WPE_EVENT_POINTER_MOVE = 3,
    WPE_EVENT_POINTER_ENTER = 4,
    WPE_EVENT_POINTER_LEAVE = 5,
    WPE_EVENT_SCROLL = 6,
    WPE_EVENT_KEYBOARD_KEY_DOWN = 7,
    WPE_EVENT_KEYBOARD_KEY_UP = 8,
    WPE_EVENT_TOUCH_DOWN = 9,
    WPE_EVENT_TOUCH_UP = 10,
    WPE_EVENT_TOUCH_MOVE = 11,
    WPE_EVENT_TOUCH_CANCEL = 12
} WPEEventType;

typedef enum {
    WPE_INPUT_SOURCE_MOUSE,
    WPE_INPUT_SOURCE_KEYBOARD,
    WPE_INPUT_SOURCE_TOUCHSCREEN,
    WPE_INPUT_SOURCE_PEN
} WPEInputSource;

typedef enum {
    WPE_MODIFIER_NONE = 0,
    WPE_MODIFIER_KEYBOARD_CONTROL = 1 << 0,
    WPE_MODIFIER_KEYBOARD_SHIFT = 1 << 1,
    WPE_MODIFIER_KEYBOARD_ALT = 1 << 2,
    WPE_MODIFIER_KEYBOARD_META = 1 << 3,
    WPE_MODIFIER_KEYBOARD_CAPS_LOCK = 1 << 4,
    WPE_MODIFIER_POINTER_BUTTON1 = 1 << 5,
    WPE_MODIFIER_POINTER_BUTTON2 = 1 << 6,
    WPE_MODIFIER_POINTER_BUTTON3 = 1 << 7
} WPEModifiers;

enum {
    WPE_BUTTON_PRIMARY = 1,
    WPE_BUTTON_MIDDLE = 2,
    WPE_BUTTON_SECONDARY = 3
};

WPEEvent *wpe_event_pointer_move_new(WPEEventType type, WPEView *view,
                                     WPEInputSource source, guint32 time,
                                     WPEModifiers modifiers, double x, double y,
                                     double delta_x, double delta_y);
WPEEvent *wpe_event_pointer_button_new(WPEEventType type, WPEView *view,
                                       WPEInputSource source, guint32 time,
                                       WPEModifiers modifiers, guint button,
                                       double x, double y, guint press_count);
WPEEvent *wpe_event_keyboard_new(WPEEventType type, WPEView *view,
                                 WPEInputSource source, guint32 time,
                                 WPEModifiers modifiers, guint keycode,
                                 guint keyval);
WPEEvent *wpe_event_scroll_new(WPEView *view, WPEInputSource source,
                               guint32 time, WPEModifiers modifiers,
                               double delta_x, double delta_y,
                               gboolean precise_deltas, gboolean is_stop,
                               double x, double y);
WPEEvent *wpe_event_touch_new(WPEEventType type, WPEView *view,
                              WPEInputSource source, guint32 time,
                              WPEModifiers modifiers, guint32 sequence_id,
                              double x, double y);
WPEEvent *wpe_event_ref(WPEEvent *event);
void wpe_event_unref(WPEEvent *event);

G_END_DECLS
#endif
