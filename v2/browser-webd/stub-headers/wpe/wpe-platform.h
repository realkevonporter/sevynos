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

#define WPE_TYPE_DISPLAY (wpe_display_get_type())
#define WPE_TYPE_VIEW (wpe_view_get_type())
#define WPE_IS_BUFFER_DMA_BUF(obj) (wpe_buffer_dma_buf_get_type() != 0 && G_TYPE_CHECK_INSTANCE_TYPE((obj), wpe_buffer_dma_buf_get_type()))
#define WPE_BUFFER_DMA_BUF(obj) ((WPEBufferDMABuf *)(obj))
#define WPE_IS_BUFFER_SHM(obj) (wpe_buffer_shm_get_type() != 0 && G_TYPE_CHECK_INSTANCE_TYPE((obj), wpe_buffer_shm_get_type()))
#define WPE_BUFFER_SHM(obj) ((WPEBufferSHM *)(obj))

GType wpe_display_get_type(void);
GType wpe_view_get_type(void);
GType wpe_buffer_dma_buf_get_type(void);
GType wpe_buffer_shm_get_type(void);

gboolean wpe_display_connect(WPEDisplay *display, GError **error);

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

typedef enum {
    WPE_PIXEL_FORMAT_ARGB8888,
    WPE_PIXEL_FORMAT_XRGB8888,
    WPE_PIXEL_FORMAT_ABGR8888,
    WPE_PIXEL_FORMAT_XBGR8888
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
