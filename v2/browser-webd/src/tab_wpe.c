/* sevyn-webd tab process: one WebKitWebView on a headless
 * WPEDisplay (WPEPlatform API, WPE WebKit 2.54, legacy API off).
 *
 * Frames: the headless view emits "buffer-rendered" with a
 * WPEBuffer (DMA-BUF on GPU, SHM in software). We forward the
 * buffer's fds to the supervisor over SCM_RIGHTS and hold our ref
 * until the host's release comes back, then call
 * wpe_view_buffer_released(). Releasing early would let WebKit
 * render into a buffer Genesis is still sampling; never releasing
 * stalls the view after the buffer pool drains. If nobody is
 * compositing, the supervisor releases immediately.
 *
 * Privacy defaults (contract invariant 3), enforced here:
 *  - tracker content filter (seed list in util.c) compiled before
 *    the first navigation; attempted tracker loads are counted via
 *    resource-load-started and reported per navigation;
 *  - third-party cookies blocked (cookie accept policy) + ITP on;
 *  - non-private tabs: persistent per-owner profile with
 *    SQLite cookie storage, so PWA/Falcon logins survive restarts;
 *  - private tabs: ephemeral network session, nothing persisted,
 *    no history/tracker events leave this process;
 *  - permission requests default to deny unless the supervisor's
 *    per-site table grants them (or the user grants via the shell,
 *    which pushes the decision down and resolves the pending ask).
 * DRM: no Widevine in WPE — status reports drm:"unavailable".
 */
#define _GNU_SOURCE
#include "gamepad_wpe.h"
#include "json.h"
#include "proto.h"
#include "tab.h"
#include "util.h"

#include <errno.h>
#include <fcntl.h>
#include <gio/gio.h>
#include <glib.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <wpe/headless/wpe-headless.h>
#include <wpe/webkit.h>
#include <wpe/wpe-platform.h>

#define SUPERVISOR_FD 3

typedef struct {
    long seq;
    WPEBuffer *buffer;        /* held ref until host release */
} HeldFrame;

typedef struct {
    WebKitPermissionRequest *request;   /* held ref */
    char *host;
    char *permission;
} PendingPermission;

typedef struct {
    char *id;                           /* fc-<pid>-<seq> */
    WebKitFileChooserRequest *request;  /* held ref */
    gboolean multiple;
    guint timeout_id;                   /* 5-minute auto-cancel */
} PendingFileChooser;

typedef struct {
    char *id;
    bool is_private;
    char *owner;        /* "browser" or pwa-* app id */
    char *state_dir;
    int width, height;
    double scale;
    GMainLoop *loop;
    WPEDisplay *display;
    WebKitWebView *view;
    WPEView *wpe_view;
    WebKitNetworkSession *session;
    WebKitUserContentManager *content_manager;
    /* content filter */
    bool filter_ready;
    bool filter_failed;
    char *pending_url;        /* first navigation waits for filter */
    /* page state */
    bool load_finished;
    int trackers_this_nav;
    bool tracker_event_sent;
    gint64 last_state_push_us;
    /* frames */
    long frame_seq;
    GList *held_frames;       /* HeldFrame* */
    /* permissions */
    Json *permissions;        /* [{host,permission,granted}] */
    GList *pending_permissions;
    /* find */
    long find_req;
    guint find_timeout_id;
    /* downloads */
    GHashTable *downloads;    /* id -> WebKitDownload* (held ref) */
    unsigned long download_seq;
    /* file chooser (upload) */
    GHashTable *file_choosers; /* id -> PendingFileChooser* */
    unsigned long file_chooser_seq;
} Tab;

static Tab *g_tab;

static void send_msg(Json *msg)   /* takes ownership */
{
    webd_send_packet(SUPERVISOR_FD, msg, NULL, 0);
    json_free(msg);
}

static void send_log(const char *message)
{
    Json *msg = json_new_obj();
    json_obj_set(msg, "type", json_new_str("log"));
    json_obj_set(msg, "message", json_new_str(message));
    send_msg(msg);
}

static void respond(long req, Json *result, const char *error)
{
    Json *msg = json_new_obj();
    json_obj_set(msg, "type", json_new_str("response"));
    json_obj_set(msg, "req", json_new_num((double)req));
    if (error)
        json_obj_set(msg, "error", json_new_str(error));
    else
        json_obj_set(msg, "result", result);
    send_msg(msg);
}

/* --- state ---------------------------------------------------------- */

static char *g_load_error; /* last main-frame load failure, or NULL */

static void push_state(bool force)
{
    Tab *t = g_tab;
    gint64 now = g_get_monotonic_time();
    if (!force && now - t->last_state_push_us < 100 * 1000)
        return;                          /* progress-notify throttle */
    t->last_state_push_us = now;
    const char *uri = webkit_web_view_get_uri(t->view);
    const char *title = webkit_web_view_get_title(t->view);
    Json *s = json_new_obj();
    json_obj_set(s, "id", json_new_str(t->id));
    json_obj_set(s, "url", json_new_str(uri ? uri : ""));
    if (title && *title) {
        json_obj_set(s, "title", json_new_str(title));
    } else if (webd_is_blank_url(uri)) {
        json_obj_set(s, "title",
                     json_new_str(t->is_private ? "Private" : "Start Page"));
    } else {
        char *host = webd_host_of(uri);
        json_obj_set(s, "title", json_new_str(*host ? host : uri));
        free(host);
    }
    json_obj_set(s, "private", json_new_bool(t->is_private));
    json_obj_set(s, "loading",
                 json_new_bool(webkit_web_view_is_loading(t->view)));
    json_obj_set(s, "progress", json_new_num(
        webkit_web_view_get_estimated_load_progress(t->view)));
    json_obj_set(s, "canGoBack",
                 json_new_bool(webkit_web_view_can_go_back(t->view)));
    json_obj_set(s, "canGoForward",
                 json_new_bool(webkit_web_view_can_go_forward(t->view)));
    json_obj_set(s, "zoom",
                 json_new_num(webd_clamp_zoom(
                     webkit_web_view_get_zoom_level(t->view))));
    /* readerAvailable / pwaInstallable are probed by JS after load
     * (probe_page_features) and patched into the next state push. */
    extern bool g_reader_available, g_pwa_installable;
    json_obj_set(s, "readerAvailable", json_new_bool(g_reader_available));
    json_obj_set(s, "pwaInstallable", json_new_bool(g_pwa_installable));
    json_obj_set(s, "trackersBlocked", json_new_num(t->trackers_this_nav));
    extern bool g_fullscreen;
    json_obj_set(s, "fullscreen", json_new_bool(g_fullscreen));
    /* Load failure is shell-visible state, not just a log line: with
     * no network the page frame may never paint, so the shell needs
     * the reason to show an offline/error surface + Retry. */
    if (g_load_error)
        json_obj_set(s, "error", json_new_str(g_load_error));
    else
        json_obj_set(s, "error", json_new_null());
    Json *msg = json_new_obj();
    json_obj_set(msg, "type", json_new_str("state"));
    json_obj_set(msg, "state", s);
    send_msg(msg);
}
bool g_reader_available, g_pwa_installable;
bool g_fullscreen;

/* HTML fullscreen (YouTube, GF65 2026-12-22): unhandled, WebKit
 * fullscreens its top-level window — WPE offscreen has none, so
 * the element only filled the web viewport and Browser chrome
 * stayed. Claim the transition (return TRUE): the shell reads
 * state.fullscreen, hides its chrome, and fullscreens the app
 * window through the host verb. */
static gboolean on_enter_fullscreen(WebKitWebView *view, gpointer data)
{
    (void)view; (void)data;
    g_fullscreen = true;
    fprintf(stderr, "sevyn-webd tab %s: enter-fullscreen\n", g_tab->id);
    fflush(stderr);
    push_state(true);
    return TRUE;
}
static gboolean on_leave_fullscreen(WebKitWebView *view, gpointer data)
{
    (void)view; (void)data;
    g_fullscreen = false;
    fprintf(stderr, "sevyn-webd tab %s: leave-fullscreen\n", g_tab->id);
    fflush(stderr);
    push_state(true);
    return TRUE;
}

/* --- frames ----------------------------------------------------------- */


/* Forward pixels as a kind=shm memfd frame (host CPU-copy path).
 * Takes ownership of msg; releases the WPE buffer either way.
 * Used for real SHM buffers and for DMA-BUFs converted via
 * wpe_buffer_import_to_pixels(). */
static void send_shm_frame(Json *msg, WPEBuffer *buffer,
                           const void *pixels, gsize size,
                           guint32 stride, const char *format)
{
    Tab *t = g_tab;
    int fd = memfd_create("sevyn-webd-frame", 0);
    if (fd < 0 || !pixels || size == 0 ||
        ftruncate(fd, (off_t)size) != 0) {
        if (fd >= 0)
            close(fd);
        json_free(msg);
        wpe_view_buffer_released(t->wpe_view, buffer);
        return;
    }
    void *map = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (map == MAP_FAILED) {
        close(fd);
        json_free(msg);
        wpe_view_buffer_released(t->wpe_view, buffer);
        return;
    }
    memcpy(map, pixels, size);
    munmap(map, size);
    json_obj_set(msg, "kind", json_new_str("shm"));
    json_obj_set(msg, "stride", json_new_num(stride));
    json_obj_set(msg, "format", json_new_str(format));
    webd_send_packet(SUPERVISOR_FD, msg, &fd, 1);
    json_free(msg);
    close(fd);
    /* The copy is ours; WebKit's buffer can go straight back. */
    wpe_view_buffer_released(t->wpe_view, buffer);
}

/* DRM fourcc -> host shm format name, or NULL if the host copy
 * path cannot name it (caller forwards the DMA-BUF as-is). */
/* WPEPixelFormat -> host shm format name. Real SHM buffers must
 * report their actual format: labelling an xrgb buffer argb8888
 * makes the host honour a zero alpha byte and paint invisible. */
static const char *shm_format_for_pixel_format(WPEPixelFormat format)
{
    switch (format) {
    /* WPE 2.54 BufferSHM supports only ARGB8888 (real header has
     * no other enumerators; the stub header invented them and the
     * Public build caught it). Anything else drops honestly. */
    case WPE_PIXEL_FORMAT_ARGB8888: return "argb8888";
    default: return NULL;
    }
}

static const char *shm_format_for_fourcc(guint32 fourcc)
{
    switch (fourcc) {
    case 0x34325241: return "argb8888";  /* AR24 */
    case 0x34325258: return "xrgb8888";  /* XR24 */
    case 0x34324241: return "abgr8888";  /* AB24 */
    case 0x34324258: return "xbgr8888";  /* XB24 */
    default: return NULL;
    }
}

static void on_buffer_rendered(WPEView *view, WPEBuffer *buffer, gpointer data)
{
    (void)view;
    (void)data;
    Tab *t = g_tab;
    long seq = ++t->frame_seq;
    int fds[WEBD_MAX_FDS];
    int n_fds = 0;
    Json *msg = json_new_obj();
    json_obj_set(msg, "type", json_new_str("frame"));
    json_obj_set(msg, "seq", json_new_num((double)seq));
    json_obj_set(msg, "width", json_new_num(wpe_buffer_get_width(buffer)));
    json_obj_set(msg, "height", json_new_num(wpe_buffer_get_height(buffer)));
    json_obj_set(msg, "scale", json_new_num(t->scale));

    if (WPE_IS_BUFFER_DMA_BUF(buffer)) {
        WPEBufferDMABuf *dmabuf = WPE_BUFFER_DMA_BUF(buffer);
        /* Frame-kind settler in the daemon log: a blank page must
         * name its buffer kind/modifier without a host-log dive.
         * First frames only — steady state stays quiet. */
        if (seq <= 5)
            fprintf(stderr,
                    "sevyn-webd tab %s frame %ld kind=dmabuf %ux%u "
                    "fourcc=0x%x modifier=0x%llx\n",
                    t->id, seq, wpe_buffer_get_width(buffer),
                    wpe_buffer_get_height(buffer),
                    wpe_buffer_dma_buf_get_format(dmabuf),
                    (unsigned long long)
                        wpe_buffer_dma_buf_get_modifier(dmabuf));
        /* DMA-BUF (tiled or linear): the host CPU-copy path must
         * drop tiled buffers, and linear buffers allocated on a
         * different GPU than the compositor (GF65 is dual-GPU)
         * may not be CPU-mappable there either — both painted
         * blank pages while the RN shell painted fine. Convert
         * every known-fourcc DMA-BUF in-tab via the real WPE
         * 2.54 API and forward as SHM; only an unknown fourcc or
         * a failed import falls through to forwarding the
         * DMA-BUF as-is below.
         * (There is no hardware-acceleration-policy setting in
         * WPE WebKit — that is WebKitGTK-only; PR #651 invented
         * it in the stub headers and broke the image build.)
         * The GBytes is owned by the buffer: copy it out now,
         * never unref it. Rows are unpadded (width * 4). */
        guint64 modifier_value = wpe_buffer_dma_buf_get_modifier(dmabuf);
        const char *shm_format =
            shm_format_for_fourcc(wpe_buffer_dma_buf_get_format(dmabuf));
        if (shm_format) {
            GError *import_error = NULL;
            GBytes *bytes =
                wpe_buffer_import_to_pixels(buffer, &import_error);
            gsize size = 0;
            const void *pixels =
                bytes ? g_bytes_get_data(bytes, &size) : NULL;
            guint32 width = (guint32)wpe_buffer_get_width(buffer);
            guint32 height = (guint32)wpe_buffer_get_height(buffer);
            if (pixels && width > 0 && height > 0 &&
                size >= (gsize)width * height * 4) {
                if (seq <= 5)
                    fprintf(stderr,
                            "sevyn-webd tab %s frame %ld kind=shm "
                            "(converted dmabuf modifier=0x%llx)\n",
                            t->id, seq,
                            (unsigned long long)modifier_value);
                send_shm_frame(msg, buffer, pixels,
                               (gsize)width * height * 4, width * 4,
                               shm_format);
                return;
            }
            /* Rate-limited, not first-frames-only: if import keeps
             * failing (wrong GPU), the log must still name it
             * minutes in, without flooding at frame rate. */
            if (seq <= 5 || seq % 300 == 0)
                fprintf(stderr,
                        "sevyn-webd tab %s frame %ld dmabuf "
                        "import_to_pixels failed: %s (forwarding "
                        "dmabuf as-is)\n",
                        t->id, seq,
                        import_error ? import_error->message : "?");
            g_clear_error(&import_error);
        } else if (seq <= 5 || seq % 300 == 0) {
            fprintf(stderr,
                    "sevyn-webd tab %s frame %ld dmabuf fourcc=0x%x "
                    "has no shm format (forwarding dmabuf as-is)\n",
                    t->id, seq, wpe_buffer_dma_buf_get_format(dmabuf));
        }
        guint n_planes = wpe_buffer_dma_buf_get_n_planes(dmabuf);
        if (n_planes > WEBD_MAX_FDS)
            n_planes = WEBD_MAX_FDS;
        Json *planes = json_new_arr();
        for (guint i = 0; i < n_planes; i++) {
            fds[n_fds++] = wpe_buffer_dma_buf_get_fd(dmabuf, i);
            Json *plane = json_new_obj();
            json_obj_set(plane, "stride", json_new_num(
                             wpe_buffer_dma_buf_get_stride(dmabuf, i)));
            json_obj_set(plane, "offset", json_new_num(
                             wpe_buffer_dma_buf_get_offset(dmabuf, i)));
            json_arr_push(planes, plane);
        }
        char modifier[32];
        snprintf(modifier, sizeof(modifier), "0x%llx",
                 (unsigned long long)wpe_buffer_dma_buf_get_modifier(dmabuf));
        json_obj_set(msg, "kind", json_new_str("dmabuf"));
        json_obj_set(msg, "fourcc", json_new_num(
                         wpe_buffer_dma_buf_get_format(dmabuf)));
        /* Modifier as hex string: JSON numbers are doubles and a
         * 64-bit DRM modifier does not survive that round-trip. */
        json_obj_set(msg, "modifier", json_new_str(modifier));
        json_obj_set(msg, "planes", planes);
    } else if (WPE_IS_BUFFER_SHM(buffer)) {
        if (seq <= 5)
            fprintf(stderr,
                    "sevyn-webd tab %s frame %ld kind=shm %ux%u\n",
                    t->id, seq, wpe_buffer_get_width(buffer),
                    wpe_buffer_get_height(buffer));
        /* Software rendering fallback: copy pixels into a memfd
         * the host can mmap. Slower than DMA-BUF, same shape. */
        WPEBufferSHM *shm = WPE_BUFFER_SHM(buffer);
        const char *shm_format =
            shm_format_for_pixel_format(wpe_buffer_shm_get_format(shm));
        if (!shm_format) {
            fprintf(stderr,
                    "sevyn-webd tab %s frame %ld kind=shm unknown "
                    "pixel format %d (dropped)\n",
                    t->id, seq, (int)wpe_buffer_shm_get_format(shm));
            json_free(msg);
            wpe_view_buffer_released(t->wpe_view, buffer);
            return;
        }
        GBytes *bytes = wpe_buffer_shm_get_data(shm);
        gsize size = 0;
        const void *pixels = bytes ? g_bytes_get_data(bytes, &size) : NULL;
        send_shm_frame(msg, buffer, pixels, size,
                       wpe_buffer_shm_get_stride(shm), shm_format);
        return;
    } else {
        fprintf(stderr,
                "sevyn-webd tab %s frame %ld kind=unknown (dropped)\n",
                t->id, seq);
        json_free(msg);
        wpe_view_buffer_released(t->wpe_view, buffer);
        return;
    }

    HeldFrame *held = g_new0(HeldFrame, 1);
    held->seq = seq;
    held->buffer = g_object_ref(buffer);
    t->held_frames = g_list_prepend(t->held_frames, held);
    if (webd_send_packet(SUPERVISOR_FD, msg, fds, n_fds) != 0) {
        /* Supervisor gone or wedged: release rather than stall. */
        t->held_frames = g_list_remove(t->held_frames, held);
        wpe_view_buffer_released(t->wpe_view, buffer);
        g_object_unref(held->buffer);
        g_free(held);
    }
    json_free(msg);
}

static void release_frame(long seq)
{
    Tab *t = g_tab;
    for (GList *l = t->held_frames; l; l = l->next) {
        HeldFrame *held = l->data;
        if (held->seq == seq) {
            t->held_frames = g_list_delete_link(t->held_frames, l);
            wpe_view_buffer_released(t->wpe_view, held->buffer);
            g_object_unref(held->buffer);
            g_free(held);
            return;
        }
    }
    /* Unknown seq: already released (disconnect force-release, SHM
     * path). A no-op, not an error. */
}

/* --- JS bridge (reader / pwa / feature probe) ------------------------ */

/* Scripts post JSON strings to window.webkit.messageHandlers.sevyn.
 * The message carries the supervisor req id so async replies route
 * back to the waiting verb. */
static const char *READER_JS =
    "(function(req){try{"
    "var root=document.querySelector('article')||document.querySelector('main')"
    "||document.querySelector('[role=main]')||document.body;"
    "var paras=[];var total=0;"
    "root.querySelectorAll('p').forEach(function(p){"
    "var text=(p.innerText||'').trim();"
    "if(text.length>40&&paras.length<200&&total<100000){paras.push(text);total+=text.length;}});"
    "if(paras.length<2||total<500){throw 'no-article';}"
    "var words=total/6;"
    "var byline=(document.querySelector('meta[name=author]')||{}).content||'';"
    "window.webkit.messageHandlers.sevyn.postMessage(JSON.stringify({req:req,"
    "result:{article:{title:document.title,byline:byline,siteName:location.hostname,"
    "minutes:Math.max(1,Math.ceil(words/200)),paragraphs:paras}}}));"
    "}catch(e){window.webkit.messageHandlers.sevyn.postMessage("
    "JSON.stringify({req:req,error:'no-article'}));}})(%ld)";

static const char *PWA_JS =
    "(async function(req,wantIcon){try{"
    "var link=document.querySelector('link[rel=\"manifest\"]');"
    "if(!link||!link.href){throw 'not-installable';}"
    "var res=await fetch(link.href);var m=await res.json();"
    "if(!m.name&&!m.short_name){throw 'not-installable';}"
    "var start=new URL(m.start_url||'.',link.href).href;"
    "var scope=new URL(m.scope||'.',start).href;"
    "var icon=null,best=-1;"
    "if(m.icons){for(var i=0;i<m.icons.length;i++){var ic=m.icons[i];"
    "if(!ic.src)continue;"
    "var sz=parseInt((ic.sizes||'0').split('x')[0])||0;"
    "var png=!ic.type||ic.type.indexOf('png')>=0||/\\.png(\\?|$)/i.test(ic.src);"
    "var score=sz+(png?100000:0);"
    "if(score>best){best=score;icon=new URL(ic.src,link.href).href;}}}"
    "var iconData=null;"
    "if(wantIcon&&icon){try{var ir=await fetch(icon);"
    "var buf=await ir.arrayBuffer();"
    "if(buf.byteLength>0&&buf.byteLength<=1048576){"
    "var bytes=new Uint8Array(buf);"
    "if(bytes[0]===0x89&&bytes[1]===0x50){var bin='';"
    "for(var j=0;j<bytes.length;j+=32768)"
    "bin+=String.fromCharCode.apply(null,bytes.subarray(j,j+32768));"
    "iconData='data:image/png;base64,'+btoa(bin);}}}catch(e){}}"
    "var display=['standalone','minimal-ui','browser','fullscreen']"
    ".indexOf(m.display)>=0?m.display:'browser';"
    "window.webkit.messageHandlers.sevyn.postMessage(JSON.stringify({req:req,"
    "result:{manifest:{name:m.name||m.short_name,shortName:m.short_name||null,"
    "startUrl:start,scope:scope,themeColor:m.theme_color||null,"
    "iconUrl:icon,iconDataUrl:iconData,display:display}}}));"
    "}catch(e){window.webkit.messageHandlers.sevyn.postMessage("
    "JSON.stringify({req:req,error:'not-installable'}));}})(%ld,%s)";

static const char *PROBE_JS =
    "(function(){try{"
    "var root=document.querySelector('article')||document.querySelector('main')"
    "||document.body;var total=0,count=0;"
    "root.querySelectorAll('p').forEach(function(p){"
    "var n=(p.innerText||'').trim().length;if(n>40){count++;total+=n;}});"
    "window.webkit.messageHandlers.sevyn.postMessage(JSON.stringify({probe:true,"
    "readerAvailable:count>=2&&total>=500,"
    "pwaInstallable:!!document.querySelector('link[rel=\"manifest\"]')}));"
    "}catch(e){}})()";

/* Passkey bridge: WPE WebKit has no WebAuthn, so Falcon injects
 * this at document start (top frame only). It implements
 * navigator.credentials.create/get for public-key credentials by
 * parking the ceremony with the supervisor; the Browser app shows
 * the consent prompt, the user enters the device passcode, and
 * `sevyn passkey create|get` (the platform authenticator, ES256,
 * attestation "none") produces the credential. Private keys never
 * enter this process — only the finished assertion/attestation
 * JSON comes back. Installed only when the engine has no native
 * PublicKeyCredential, so a future WPE with real WebAuthn wins.
 *
 * Honest limits surfaced to the page: cross-platform (USB/NFC/BLE)
 * authenticators are NotSupportedError (no libfido2 path on this
 * device), conditional mediation is unavailable, extensions are
 * not processed (getClientExtensionResults returns {}). */
static const char *PASSKEY_BRIDGE_JS =
    "(function(){"
    "if(window.__sevynPasskeyBridge)return;"
    "if(window.PublicKeyCredential&&navigator.credentials&&"
    "navigator.credentials.create)return;"
    "window.__sevynPasskeyBridge=true;"
    "var pending={},seq=0;"
    "function b64url(buf){var bytes=new Uint8Array(buf),bin='';"
    "for(var i=0;i<bytes.length;i+=32768)"
    "bin+=String.fromCharCode.apply(null,bytes.subarray(i,i+32768));"
    "return btoa(bin).replace(/\\+/g,'-').replace(/\\//g,'_')"
    ".replace(/=+$/,'');}"
    "function unb64url(s){s=s.replace(/-/g,'+').replace(/_/g,'/');"
    "while(s.length%4)s+='=';var bin=atob(s),bytes=new Uint8Array(bin.length);"
    "for(var i=0;i<bin.length;i++)bytes[i]=bin.charCodeAt(i);"
    "return bytes.buffer;}"
    "function domError(name,message){"
    "try{return new DOMException(message,name);}"
    "catch(e){var err=new Error(message);err.name=name;return err;}}"
    "window.__sevynPasskeyResolve=function(id,result){"
    "var entry=pending[id];if(!entry)return;delete pending[id];"
    "clearTimeout(entry.timer);"
    "if(!result||result.error){"
    "entry.reject(domError((result&&result.name)||'NotAllowedError',"
    "(result&&result.error)||'passkey ceremony failed'));return;}"
    "var response={clientDataJSON:unb64url(result.response.clientDataJSON)};"
    "if(result.response.attestationObject){"
    "response.attestationObject=unb64url(result.response.attestationObject);"
    "response.getTransports=function(){return['internal'];};}"
    "if(result.response.authenticatorData){"
    "response.authenticatorData=unb64url(result.response.authenticatorData);"
    "response.signature=unb64url(result.response.signature);"
    "response.userHandle=result.response.userHandle?"
    "unb64url(result.response.userHandle):null;}"
    "entry.resolve({id:result.id,rawId:unb64url(result.rawId),"
    "type:'public-key',authenticatorAttachment:'platform',"
    "response:response,getClientExtensionResults:function(){return{};}});};"
    "function ceremony(kind,options){"
    "return new Promise(function(resolve,reject){"
    "var pk=options&&options.publicKey;"
    "if(!pk){reject(domError('TypeError',"
    "'only public-key credentials are supported'));return;}"
    "if(options.mediation==='conditional'){"
    "reject(domError('NotSupportedError',"
    "'conditional mediation is not available on SevynOS'));return;}"
    "var request={origin:location.origin,"
    "rpId:(pk.rp&&pk.rp.id)||location.hostname,"
    "challenge:b64url(pk.challenge)};"
    "if(kind==='create'){"
    "var sel=pk.authenticatorSelection||{};"
    "if(sel.authenticatorAttachment==='cross-platform'){"
    "reject(domError('NotSupportedError',"
    "'USB security keys are not supported on this device'));return;}"
    "request.rpName=(pk.rp&&pk.rp.name)||'';"
    "request.userId=b64url(pk.user.id);"
    "request.userName=pk.user.name||'';"
    "request.userDisplayName=pk.user.displayName||'';"
    "request.excludeCredentials=(pk.excludeCredentials||[])"
    ".map(function(c){return b64url(c.id);});"
    "request.algorithms=(pk.pubKeyCredParams||[])"
    ".map(function(p){return p.alg;});"
    "}else{"
    "request.allowCredentials=(pk.allowCredentials||[])"
    ".map(function(c){return b64url(c.id);});}"
    "var id='pk-'+Date.now()+'-'+(++seq)+'-'"
    "+Math.floor(Math.random()*1e9);"
    "var timeout=pk.timeout||60000;"
    "pending[id]={resolve:resolve,reject:reject,timer:setTimeout("
    "function(){delete pending[id];"
    "try{window.webkit.messageHandlers.sevyn.postMessage("
    "JSON.stringify({passkeyCancel:id}));}catch(e){}"
    "reject(domError('NotAllowedError','passkey ceremony timed out'));},"
    "timeout)};"
    "window.webkit.messageHandlers.sevyn.postMessage(JSON.stringify("
    "{passkey:true,id:id,kind:kind,request:request}));"
    "});}"
    "function PublicKeyCredential(){}"
    "PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable="
    "function(){return Promise.resolve(true);};"
    "PublicKeyCredential.isConditionalMediationAvailable="
    "function(){return Promise.resolve(false);};"
    "window.PublicKeyCredential=PublicKeyCredential;"
    "var credentials={"
    "create:function(options){return ceremony('create',options);},"
    "get:function(options){return ceremony('get',options);},"
    "preventSilentAccess:function(){return Promise.resolve();},"
    "store:function(){return Promise.resolve();}};"
    "try{Object.defineProperty(navigator,'credentials',"
    "{value:credentials,configurable:true});}"
    "catch(e){navigator.credentials=credentials;}"
    "})()";

static void eval_js(const char *script)
{
    webkit_web_view_evaluate_javascript(g_tab->view, script, -1, NULL, NULL,
                                        NULL, NULL, NULL);
}

static void on_script_message(WebKitUserContentManager *manager, JSCValue *value,
                              gpointer data)
{
    (void)manager;
    (void)data;
    char *text = jsc_value_to_string(value);
    if (!text)
        return;
    Json *msg = json_parse(text);
    g_free(text);
    if (!msg)
        return;
    if (json_obj_get_bool(msg, "passkey", false)) {
        /* WebAuthn ceremony from the injected bridge: forward to
         * the supervisor, which parks it for the Browser app's
         * consent prompt (and checks the claimed origin against
         * this tab's real URL — the page can post here directly). */
        Json *fwd = json_new_obj();
        json_obj_set(fwd, "type", json_new_str("passkey-request"));
        json_obj_set(fwd, "id",
                     json_new_str(json_obj_get_str(msg, "id", "")));
        json_obj_set(fwd, "kind",
                     json_new_str(json_obj_get_str(msg, "kind", "")));
        Json *request = json_obj_get(msg, "request");
        json_obj_set(fwd, "request",
                     request ? json_clone(request) : json_new_obj());
        send_msg(fwd);
    } else if (json_obj_get_str(msg, "passkeyCancel", NULL)) {
        Json *fwd = json_new_obj();
        json_obj_set(fwd, "type", json_new_str("passkey-cancel"));
        json_obj_set(fwd, "id",
                     json_new_str(json_obj_get_str(msg, "passkeyCancel",
                                                   "")));
        send_msg(fwd);
    } else if (json_obj_get_bool(msg, "probe", false)) {
        g_reader_available = json_obj_get_bool(msg, "readerAvailable", false);
        g_pwa_installable = json_obj_get_bool(msg, "pwaInstallable", false);
        push_state(true);
    } else if (json_obj_get(msg, "req")) {
        long req = (long)json_obj_get_num(msg, "req", -1);
        Json *result = json_obj_get(msg, "result");
        const char *error = json_obj_get_str(msg, "error", NULL);
        if (result)
            respond(req, json_clone(result), NULL);
        else
            respond(req, NULL, error ? error : "js-error");
    }
    json_free(msg);
}

/* --- navigation / privacy counting ----------------------------------- */

static void send_history_and_trackers(void)
{
    Tab *t = g_tab;
    if (t->is_private)
        return;                      /* private leaves nothing behind */
    const char *uri = webkit_web_view_get_uri(t->view);
    if (!uri || webd_is_blank_url(uri))
        return;
    Json *hist = json_new_obj();
    json_obj_set(hist, "type", json_new_str("history"));
    json_obj_set(hist, "url", json_new_str(uri));
    const char *title = webkit_web_view_get_title(t->view);
    json_obj_set(hist, "title", json_new_str(title ? title : ""));
    send_msg(hist);
    if (t->trackers_this_nav > 0 && !t->tracker_event_sent) {
        t->tracker_event_sent = true;
        char *host = webd_host_of(uri);
        Json *tr = json_new_obj();
        json_obj_set(tr, "type", json_new_str("tracker"));
        json_obj_set(tr, "host", json_new_str(host));
        json_obj_set(tr, "blocked", json_new_num(t->trackers_this_nav));
        send_msg(tr);
        free(host);
    }
}

/* Outlook compat (GF65 2026-12-21): Microsoft supports Outlook in
 * Safari only on macOS, so our Linux+Safari hybrid UA gets the
 * unsupported/basic StartupData (OwaBasicUnsupportedException ->
 * "undefined|undefined" SyntaxError, "Something went wrong").
 * Upstream's UA quirk covers outlook.office.com, not
 * outlook.live.com. For Microsoft mail/auth hosts only, accept the
 * navigation with a coherent macOS Safari UA via the 2.54
 * per-navigation WebKitWebsitePolicies custom-user-agent; every
 * other navigation returns FALSE and keeps the default UA. */
/* Popup (window.open / target=_blank — OAuth sign-in popups):
 * there is no second window in this engine, so ask the
 * supervisor to open a real new tab (inheriting this tab's
 * privacy) instead of dropping the navigation. Sent from both
 * the create signal and the new-window policy decision; the
 * supervisor dedupes when WebKit fires both. */
static void request_popup_tab(const char *uri)
{
    if (!uri || !*uri)
        return;
    Json *msg = json_new_obj();
    json_obj_set(msg, "type", json_new_str("open-popup"));
    json_obj_set(msg, "url", json_new_str(uri));
    send_msg(msg);
}

static WebKitWebView *on_create(WebKitWebView *view,
                                WebKitNavigationAction *action,
                                gpointer data)
{
    (void)view; (void)data;
    WebKitURIRequest *request =
        action ? webkit_navigation_action_get_request(action) : NULL;
    request_popup_tab(request ? webkit_uri_request_get_uri(request) : NULL);
    return NULL; /* no in-process view: the supervisor tab is it */
}

static gboolean on_decide_policy(WebKitWebView *view,
                                 WebKitPolicyDecision *decision,
                                 WebKitPolicyDecisionType type,
                                 gpointer data)
{
    (void)view; (void)data;
    if (type == WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION) {
        WebKitNavigationAction *action =
            webkit_navigation_policy_decision_get_navigation_action(
                WEBKIT_NAVIGATION_POLICY_DECISION(decision));
        WebKitURIRequest *request =
            action ? webkit_navigation_action_get_request(action) : NULL;
        request_popup_tab(request ? webkit_uri_request_get_uri(request) : NULL);
        webkit_policy_decision_ignore(decision);
        return TRUE;
    }
    if (type != WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION)
        return FALSE;
    WebKitNavigationAction *action =
        webkit_navigation_policy_decision_get_navigation_action(
            WEBKIT_NAVIGATION_POLICY_DECISION(decision));
    if (!action)
        return FALSE;
    WebKitURIRequest *request = webkit_navigation_action_get_request(action);
    const char *uri = request ? webkit_uri_request_get_uri(request) : NULL;
    char *host = webd_host_of(uri ? uri : "");
    bool microsoft_mail = webd_is_microsoft_mail_host(host);
    free(host);
    if (!microsoft_mail)
        return FALSE;
    WebKitWebsitePolicies *policies =
        webkit_website_policies_new_with_policies(
            "custom-user-agent", webd_microsoft_mail_user_agent(),
            NULL);
    webkit_policy_decision_use_with_policies(decision, policies);
    g_object_unref(policies);
    return TRUE;
}

static void on_load_changed(WebKitWebView *view, WebKitLoadEvent event,
                            gpointer data)
{
    (void)data;
    Tab *t = g_tab;
    {
        const char *uri = webkit_web_view_get_uri(view);
        char *message = g_strdup_printf("load-changed event=%d uri=%s",
                                        (int)event, uri ? uri : "");
        send_log(message);
        g_free(message);
    }
    switch (event) {
    case WEBKIT_LOAD_STARTED:
        g_clear_pointer(&g_load_error, g_free);
        t->load_finished = false;
        t->trackers_this_nav = 0;
        t->tracker_event_sent = false;
        g_reader_available = false;
        g_pwa_installable = false;
        break;
    case WEBKIT_LOAD_FINISHED:
        t->load_finished = true;
        send_history_and_trackers();
        eval_js(PROBE_JS);
        break;
    default:
        break;
    }
    push_state(true);
}

static gboolean on_load_failed(WebKitWebView *view, WebKitLoadEvent event,
                               const char *uri, GError *error, gpointer data)
{
    (void)view;
    (void)event;
    (void)data;
    char *message = g_strdup_printf("load-failed %s: %s", uri,
                                    error ? error->message : "?");
    send_log(message);
    g_free(message);
    g_free(g_load_error);
    g_load_error = g_strdup(error ? error->message : "Page failed to load");
    push_state(true);
    return FALSE;                    /* show WebKit's error page */
}

/* TLS failures get their own log line + error state. Without this
 * handler a certificate/trust failure (e.g. an empty staged trust
 * store) presents as a blank page with nothing in the log to split
 * TLS from rendering. Returning FALSE keeps WebKit's default error
 * page; we never auto-accept a bad certificate. */
static gboolean on_load_failed_with_tls_errors(WebKitWebView *view,
                                               const char *uri,
                                               GTlsCertificate *certificate,
                                               GTlsCertificateFlags errors,
                                               gpointer data)
{
    (void)view;
    (void)certificate;
    (void)data;
    char *message = g_strdup_printf(
        "load-failed-with-tls-errors %s: certificate flags 0x%x", uri,
        (unsigned)errors);
    send_log(message);
    g_free(message);
    g_free(g_load_error);
    g_load_error = g_strdup_printf(
        "Secure connection failed (certificate error 0x%x)",
        (unsigned)errors);
    push_state(true);
    return FALSE;                    /* show WebKit's error page */
}

static void on_resource_load_started(WebKitWebView *view,
                                     WebKitWebResource *resource,
                                     WebKitURIRequest *request, gpointer data)
{
    (void)view;
    (void)resource;
    (void)data;
    Tab *t = g_tab;
    const char *uri = webkit_uri_request_get_uri(request);
    if (!uri)
        return;
    char *host = webd_host_of(uri);
    char *page_host = webd_host_of(webkit_web_view_get_uri(t->view));
    /* Count attempted third-party tracker loads. The content filter
     * blocks them; this counter is what the Privacy Report sums.
     * Same-host loads are first-party and never counted. */
    if (*host && strcmp(host, page_host) != 0 && webd_is_tracker_host(host)) {
        t->trackers_this_nav++;
        push_state(false);
    }
    free(host);
    free(page_host);
}

static void on_web_process_terminated(WebKitWebView *view,
                                      WebKitWebProcessTerminationReason reason,
                                      gpointer data)
{
    (void)view;
    (void)data;
    char *message = g_strdup_printf("web process terminated (reason %d)",
                                    (int)reason);
    send_log(message);
    g_free(message);
    Json *ev = json_new_obj();
    json_obj_set(ev, "type", json_new_str("event"));
    json_obj_set(ev, "event", json_new_str("tab-crashed"));
    send_msg(ev);
    /* Exit: the supervisor marks the tab crashed and reload
     * respawns a fresh tab process at the same URL. */
    _exit(70);
}

/* --- permissions -------------------------------------------------------- */

static int permission_decision(const char *host, const char *permission)
{
    Tab *t = g_tab;
    if (!t->permissions)
        return -1;
    for (size_t i = 0; i < t->permissions->len; i++) {
        Json *d = t->permissions->items[i];
        if (strcmp(json_obj_get_str(d, "host", ""), host) == 0 &&
            strcmp(json_obj_get_str(d, "permission", ""), permission) == 0)
            return json_obj_get_bool(d, "granted", false) ? 1 : 0;
    }
    return -1;
}

/* Map a WebKitPermissionRequest subclass to contract permissions by
 * GType name — avoids depending on per-type check macros. User-media
 * covers camera+microphone together: both must be granted. */
static const char *permission_names_for_request(WebKitPermissionRequest *request,
                                                const char **second)
{
    *second = NULL;
    const char *type = g_type_name(G_OBJECT_TYPE(request));
    if (!type)
        return NULL;
    if (strstr(type, "Geolocation"))
        return "location";
    if (strstr(type, "Notification"))
        return "notifications";
    if (strstr(type, "Clipboard"))
        return "clipboard";
    if (strstr(type, "UserMedia")) {
        *second = "microphone";
        return "camera";
    }
    return NULL;
}

static gboolean on_permission_request(WebKitWebView *view,
                                      WebKitPermissionRequest *request,
                                      gpointer data)
{
    (void)data;
    Tab *t = g_tab;
    const char *second = NULL;
    const char *permission = permission_names_for_request(request, &second);
    char *host = webd_host_of(webkit_web_view_get_uri(view));
    if (!permission) {
        webkit_permission_request_deny(request);
        free(host);
        return TRUE;
    }
    int decision = permission_decision(host, permission);
    if (second && decision == 1)
        decision = permission_decision(host, second);
    if (decision == 1) {
        webkit_permission_request_allow(request);
    } else if (decision == 0) {
        webkit_permission_request_deny(request);
    } else {
        /* Unknown: hold the request, ask the shell via the
         * supervisor. Default stays deny until a grant arrives. */
        PendingPermission *pending = g_new0(PendingPermission, 1);
        pending->request = g_object_ref(request);
        pending->host = strdup(host);
        pending->permission = strdup(permission);
        t->pending_permissions = g_list_prepend(t->pending_permissions, pending);
        Json *ev = json_new_obj();
        json_obj_set(ev, "type", json_new_str("permission-request"));
        json_obj_set(ev, "host", json_new_str(host));
        json_obj_set(ev, "permission", json_new_str(permission));
        send_msg(ev);
    }
    free(host);
    return TRUE;
}

static void apply_permission_decision(const char *host, const char *permission,
                                      bool granted)
{
    Tab *t = g_tab;
    /* Update the local table. */
    if (!t->permissions)
        t->permissions = json_new_arr();
    bool found = false;
    for (size_t i = 0; i < t->permissions->len; i++) {
        Json *d = t->permissions->items[i];
        if (strcmp(json_obj_get_str(d, "host", ""), host) == 0 &&
            strcmp(json_obj_get_str(d, "permission", ""), permission) == 0) {
            json_obj_set(d, "granted", json_new_bool(granted));
            found = true;
        }
    }
    if (!found) {
        Json *d = json_new_obj();
        json_obj_set(d, "host", json_new_str(host));
        json_obj_set(d, "permission", json_new_str(permission));
        json_obj_set(d, "granted", json_new_bool(granted));
        json_arr_push(t->permissions, d);
    }
    /* Resolve pending asks for this host+permission. */
    for (GList *l = t->pending_permissions; l;) {
        PendingPermission *pending = l->data;
        GList *next = l->next;
        if (strcmp(pending->host, host) == 0 &&
            strcmp(pending->permission, permission) == 0) {
            if (granted)
                webkit_permission_request_allow(pending->request);
            else
                webkit_permission_request_deny(pending->request);
            g_object_unref(pending->request);
            free(pending->host);
            free(pending->permission);
            g_free(pending);
            t->pending_permissions =
                g_list_delete_link(t->pending_permissions, l);
        }
        l = next;
    }
}

/* --- file chooser (upload) ---------------------------------------------- */

/* A page <input type=file> (or a site's upload button driving one)
 * fires "run-file-chooser". There is no GTK dialog in this daemon:
 * hold the request, ask the shell through the supervisor
 * (file-chooser-request event + `sevyn web file-chooser` verb), and
 * answer with select_files/cancel when the shell resolves it
 * (`sevyn web file-chooser-resolve <id> <json-array>`, empty =
 * cancel). Returning TRUE claims the chooser; returning FALSE would
 * leave the page's upload dead with no surface at all. A request
 * nobody answers auto-cancels after 5 minutes so the page never
 * wedges on a forgotten picker. Upload progress after selection is
 * the site's own UI — webd only hands over the paths. */
#define FILE_CHOOSER_TIMEOUT_SECONDS 300
#define FILE_CHOOSER_MAX_FILES 32

static void emit_file_chooser_resolved(const char *id, Json *files)
{
    Json *ev = json_new_obj();
    json_obj_set(ev, "type", json_new_str("event"));
    json_obj_set(ev, "event", json_new_str("file-chooser-resolved"));
    json_obj_set(ev, "id", json_new_str(id));
    json_obj_set(ev, "files", files);   /* takes ownership */
    send_msg(ev);
}

static void free_pending_file_chooser(PendingFileChooser *pending)
{
    g_object_unref(pending->request);
    free(pending->id);
    g_free(pending);
}

static gboolean on_file_chooser_timeout(gpointer data)
{
    PendingFileChooser *pending = data;
    Tab *t = g_tab;
    if (g_hash_table_lookup(t->file_choosers, pending->id) != pending)
        return G_SOURCE_REMOVE;         /* already resolved */
    g_hash_table_remove(t->file_choosers, pending->id);
    pending->timeout_id = 0;
    fprintf(stderr, "sevyn-webd tab %s: file chooser %s timed out "
            "after %ds, cancelling\n", t->id, pending->id,
            FILE_CHOOSER_TIMEOUT_SECONDS);
    fflush(stderr);
    webkit_file_chooser_request_cancel(pending->request);
    emit_file_chooser_resolved(pending->id, json_new_arr());
    free_pending_file_chooser(pending);
    return G_SOURCE_REMOVE;
}

static gboolean on_run_file_chooser(WebKitWebView *view,
                                    WebKitFileChooserRequest *request,
                                    gpointer data)
{
    (void)data;
    Tab *t = g_tab;
    PendingFileChooser *pending = g_new0(PendingFileChooser, 1);
    char id[64];
    snprintf(id, sizeof(id), "fc-%d-%lu", (int)getpid(),
             ++t->file_chooser_seq);
    pending->id = strdup(id);
    pending->request = g_object_ref(request);
    pending->multiple =
        webkit_file_chooser_request_get_select_multiple(request);
    pending->timeout_id = g_timeout_add_seconds(
        FILE_CHOOSER_TIMEOUT_SECONDS, on_file_chooser_timeout, pending);
    g_hash_table_insert(t->file_choosers, strdup(id), pending);

    char *host = webd_host_of(webkit_web_view_get_uri(view));
    Json *accept = json_new_arr();
    const gchar *const *mime_types =
        webkit_file_chooser_request_get_mime_types(request);
    if (mime_types)
        for (int i = 0; mime_types[i] && i < 64; i++)
            json_arr_push(accept, json_new_str(mime_types[i]));
    Json *ev = json_new_obj();
    json_obj_set(ev, "type", json_new_str("file-chooser-request"));
    json_obj_set(ev, "id", json_new_str(id));
    json_obj_set(ev, "host", json_new_str(host));
    json_obj_set(ev, "multiple", json_new_bool(pending->multiple));
    json_obj_set(ev, "accept", accept);
    send_msg(ev);
    free(host);
    return TRUE;
}

static void resolve_file_chooser(const char *id, Json *files)
{
    Tab *t = g_tab;
    PendingFileChooser *pending =
        id ? g_hash_table_lookup(t->file_choosers, id) : NULL;
    if (!pending) {
        fprintf(stderr, "sevyn-webd tab %s: file-chooser-resolve "
                "unknown id %s (no-op)\n", t->id, id ? id : "(null)");
        fflush(stderr);
        return;
    }
    g_hash_table_remove(t->file_choosers, id);
    if (pending->timeout_id)
        g_source_remove(pending->timeout_id);

    /* Only absolute paths to existing readable regular files reach
     * WebKit, capped at 32 (1 when the page asked for single
     * selection). Anything else is dropped; if nothing valid
     * remains the page gets a cancel, never a wedge. */
    int cap = pending->multiple ? FILE_CHOOSER_MAX_FILES : 1;
    const gchar **paths = g_new0(const gchar *, (size_t)cap + 1);
    Json *selected = json_new_arr();
    int n = 0;
    if (files && files->type == JSON_ARR) {
        for (size_t i = 0; i < files->len && n < cap; i++) {
            Json *item = files->items[i];
            if (item->type != JSON_STR || item->str[0] != '/')
                continue;
            struct stat st;
            if (stat(item->str, &st) != 0 || !S_ISREG(st.st_mode) ||
                access(item->str, R_OK) != 0) {
                fprintf(stderr, "sevyn-webd tab %s: file chooser %s "
                        "dropping invalid path %s\n", t->id, id,
                        item->str);
                fflush(stderr);
                continue;
            }
            paths[n++] = strdup(item->str);
            json_arr_push(selected, json_new_str(item->str));
        }
    }
    if (n > 0)
        webkit_file_chooser_request_select_files(pending->request, paths);
    else
        webkit_file_chooser_request_cancel(pending->request);
    emit_file_chooser_resolved(id, selected);
    for (int i = 0; i < n; i++)
        free((void *)paths[i]);
    g_free(paths);
    free_pending_file_chooser(pending);
}

/* --- downloads ---------------------------------------------------------- */

static void send_download_state(const char *id, WebKitDownload *download,
                                const char *state)
{
    Tab *t = g_tab;
    WebKitURIResponse *response = webkit_download_get_response(download);
    const char *uri = response ? webkit_uri_response_get_uri(response) : NULL;
    const char *destination = webkit_download_get_destination(download);
    const char *filename = destination ? strrchr(destination, '/') : NULL;
    filename = filename ? filename + 1 : "download";
    guint64 total = response ? webkit_uri_response_get_content_length(response) : 0;
    Json *dl = json_new_obj();
    json_obj_set(dl, "id", json_new_str(id));
    json_obj_set(dl, "filename", json_new_str(filename));
    json_obj_set(dl, "url", json_new_str(uri ? uri : ""));
    json_obj_set(dl, "bytesDone", json_new_num(
                     (double)webkit_download_get_received_data_length(download)));
    if (total > 0)
        json_obj_set(dl, "bytesTotal", json_new_num((double)total));
    else
        json_obj_set(dl, "bytesTotal", json_new_null());
    json_obj_set(dl, "state", json_new_str(state));
    if (strcmp(state, "done") == 0 && destination)
        json_obj_set(dl, "path", json_new_str(destination));
    /* No scanner hook exists yet; scanned is honestly false. */
    json_obj_set(dl, "scanned", json_new_bool(false));
    json_obj_set(dl, "_tab", json_new_str(t->id));
    Json *msg = json_new_obj();
    json_obj_set(msg, "type", json_new_str("download"));
    json_obj_set(msg, "download", dl);
    send_msg(msg);
}

static gboolean on_download_decide_destination(WebKitDownload *download,
                                               const char *suggested_filename,
                                               gpointer data)
{
    const char *id = data;
    const char *home = g_get_home_dir();
    char *dir = g_build_filename(home, "Downloads", NULL);
    g_mkdir_with_parents(dir, 0755);
    /* Never trust the suggested name as a path. */
    const char *base = suggested_filename ? strrchr(suggested_filename, '/') : NULL;
    base = base ? base + 1 : (suggested_filename ? suggested_filename : "download");
    if (!*base || strcmp(base, ".") == 0 || strcmp(base, "..") == 0)
        base = "download";
    char *path = g_build_filename(dir, base, NULL);
    for (int i = 1; g_file_test(path, G_FILE_TEST_EXISTS); i++) {
        g_free(path);
        char *name = g_strdup_printf("%s (%d)", base, i);
        path = g_build_filename(dir, name, NULL);
        g_free(name);
    }
    webkit_download_set_destination(download, path);
    send_download_state(id, download, "downloading");
    g_free(dir);
    g_free(path);
    return TRUE;
}

static void on_download_progress(WebKitDownload *download, GParamSpec *pspec,
                                 gpointer data)
{
    (void)pspec;
    send_download_state(data, download, "downloading");
}
static void on_download_finished(WebKitDownload *download, gpointer data)
{
    send_download_state(data, download, "done");
}
static void on_download_failed(WebKitDownload *download, GError *error,
                               gpointer data)
{
    (void)error;
    send_download_state(data, download, "failed");
}

static void on_download_started(WebKitNetworkSession *session,
                                WebKitDownload *download, gpointer data)
{
    (void)session;
    (void)data;
    Tab *t = g_tab;
    char *id = g_strdup_printf("dl-%d-%lu", (int)getpid(), ++t->download_seq);
    g_hash_table_insert(t->downloads, g_strdup(id), g_object_ref(download));
    g_signal_connect(download, "decide-destination",
                     G_CALLBACK(on_download_decide_destination), g_strdup(id));
    g_signal_connect(download, "notify::estimated-progress",
                     G_CALLBACK(on_download_progress), g_strdup(id));
    g_signal_connect(download, "finished",
                     G_CALLBACK(on_download_finished), g_strdup(id));
    g_signal_connect(download, "failed",
                     G_CALLBACK(on_download_failed), g_strdup(id));
    g_free(id);
}

/* --- content filter ------------------------------------------------------ */

static void maybe_navigate_pending(void)
{
    Tab *t = g_tab;
    if (t->pending_url && (t->filter_ready || t->filter_failed)) {
        char *url = t->pending_url;
        t->pending_url = NULL;
        webkit_web_view_load_uri(t->view, url);
        free(url);
    }
}

static void on_filter_saved(GObject *source, GAsyncResult *result, gpointer data)
{
    (void)data;
    Tab *t = g_tab;
    GError *error = NULL;
    WebKitUserContentFilter *filter =
        webkit_user_content_filter_store_save_finish(
            (WebKitUserContentFilterStore *)source, result, &error);
    if (filter) {
        webkit_user_content_manager_add_filter(t->content_manager, filter);
        g_object_unref(filter);
        t->filter_ready = true;
    } else {
        /* Blocking failed to compile: navigate anyway (a browser
         * that will not load pages is worse), but say so in the log
         * and stop claiming blocks — tracker counting continues as
         * attempted loads only. This path needs a GF65 check. */
        char *message = g_strdup_printf("content filter failed: %s",
                                        error ? error->message : "?");
        send_log(message);
        g_free(message);
        t->filter_failed = true;
    }
    g_clear_error(&error);
    maybe_navigate_pending();
}

static gboolean on_filter_timeout(gpointer data)
{
    (void)data;
    if (!g_tab->filter_ready && !g_tab->filter_failed) {
        send_log("content filter compile timed out; navigating unfiltered");
        g_tab->filter_failed = true;
        maybe_navigate_pending();
    }
    return G_SOURCE_REMOVE;
}

static void compile_content_filter(void)
{
    Tab *t = g_tab;
    /* Safari content-blocker rule format: one block rule covering
     * the seed tracker domains and their subdomains. */
    Json *rules = json_new_arr();
    Json *rule = json_new_obj();
    Json *trigger = json_new_obj();
    json_obj_set(trigger, "url-filter", json_new_str(".*"));
    Json *domains = json_new_arr();
    const char *const *trackers = webd_tracker_domains();
    for (int i = 0; trackers[i]; i++) {
        char *pattern = NULL;
        if (asprintf(&pattern, "*%s", trackers[i]) >= 0) {
            json_arr_push(domains, json_new_str(pattern));
            free(pattern);
        }
    }
    json_obj_set(trigger, "if-domain", domains);
    json_obj_set(trigger, "load-type", json_new_arr());
    /* load-type empty = all; drop the key instead for strict parsers */
    Json *clean_trigger = json_new_obj();
    json_obj_set(clean_trigger, "url-filter", json_new_str(".*"));
    json_obj_set(clean_trigger, "if-domain", json_clone(domains));
    json_free(trigger);
    json_obj_set(rule, "trigger", clean_trigger);
    Json *action = json_new_obj();
    json_obj_set(action, "type", json_new_str("block"));
    json_obj_set(rule, "action", action);
    json_arr_push(rules, rule);
    char *text = json_stringify(rules);
    json_free(rules);

    char *store_path;
    if (t->is_private) {
        /* Rules are generic, but a private tab writes nothing to
         * the profile: compile into a per-process tmp dir. */
        store_path = g_strdup_printf("/tmp/sevyn-webd-filters-%d", (int)getpid());
    } else {
        store_path = g_build_filename(t->state_dir, "content-filters", NULL);
    }
    /* Store dir must exist or save fails "Internal I/O error"
     * (GF65 2026-12-20) and every tab navigates unfiltered. */
    g_mkdir_with_parents(store_path, 0700);
    WebKitUserContentFilterStore *store =
        webkit_user_content_filter_store_new(store_path);
    GBytes *source = g_bytes_new_take(text, strlen(text));
    webkit_user_content_filter_store_save(store, "sevyn-shield-v1", source,
                                          NULL, on_filter_saved, NULL);
    g_bytes_unref(source);
    g_object_unref(store);
    g_free(store_path);
    g_timeout_add_seconds(3, on_filter_timeout, NULL);
}

/* --- input ---------------------------------------------------------------- */

static WPEModifiers parse_modifiers(Json *event)
{
    /* real WPE 2.54 headers have no WPE_MODIFIER_NONE enumerator */
    WPEModifiers modifiers = 0;
    Json *list = json_obj_get(event, "modifiers");
    if (!list || list->type != JSON_ARR)
        return modifiers;
    for (size_t i = 0; i < list->len; i++) {
        const char *name = list->items[i]->type == JSON_STR
                               ? list->items[i]->str : "";
        if (strcmp(name, "control") == 0)
            modifiers |= WPE_MODIFIER_KEYBOARD_CONTROL;
        else if (strcmp(name, "shift") == 0)
            modifiers |= WPE_MODIFIER_KEYBOARD_SHIFT;
        else if (strcmp(name, "alt") == 0)
            modifiers |= WPE_MODIFIER_KEYBOARD_ALT;
        else if (strcmp(name, "meta") == 0)
            modifiers |= WPE_MODIFIER_KEYBOARD_META;
        else if (strcmp(name, "caps-lock") == 0)
            modifiers |= WPE_MODIFIER_KEYBOARD_CAPS_LOCK;
    }
    return modifiers;
}

static void handle_input(Json *event)
{
    Tab *t = g_tab;
    const char *kind = json_obj_get_str(event, "kind", "");
    double x = json_obj_get_num(event, "x", 0);
    double y = json_obj_get_num(event, "y", 0);
    guint32 time = (guint32)json_obj_get_num(event, "time", webd_now_ms());
    WPEModifiers modifiers = parse_modifiers(event);
    WPEEvent *wpe_event = NULL;

    if (strcmp(kind, "pointer-move") == 0 ||
        strcmp(kind, "pointer-enter") == 0 ||
        strcmp(kind, "pointer-leave") == 0) {
        WPEEventType type = strcmp(kind, "pointer-enter") == 0
                                ? WPE_EVENT_POINTER_ENTER
                            : strcmp(kind, "pointer-leave") == 0
                                ? WPE_EVENT_POINTER_LEAVE
                                : WPE_EVENT_POINTER_MOVE;
        wpe_event = wpe_event_pointer_move_new(
            type, t->wpe_view, WPE_INPUT_SOURCE_MOUSE, time, modifiers, x, y,
            json_obj_get_num(event, "deltaX", 0),
            json_obj_get_num(event, "deltaY", 0));
    } else if (strcmp(kind, "pointer-down") == 0 ||
               strcmp(kind, "pointer-up") == 0) {
        bool down = strcmp(kind, "pointer-down") == 0;
        guint button = (guint)json_obj_get_num(event, "button", 1);
        guint wpe_button = button == 3 ? WPE_BUTTON_SECONDARY
                           : button == 2 ? WPE_BUTTON_MIDDLE
                                         : WPE_BUTTON_PRIMARY;
        /* pressCount: real count on down, 0 on up — WPE asserts
         * otherwise and silently drops the release. */
        guint press_count = down
                                ? (guint)json_obj_get_num(event, "pressCount", 1)
                                : 0;
        if (down && press_count == 0)
            press_count = 1;
        wpe_event = wpe_event_pointer_button_new(
            down ? WPE_EVENT_POINTER_DOWN : WPE_EVENT_POINTER_UP, t->wpe_view,
            WPE_INPUT_SOURCE_MOUSE, time, modifiers, wpe_button, x, y,
            press_count);
    } else if (strcmp(kind, "scroll") == 0) {
        wpe_event = wpe_event_scroll_new(
            t->wpe_view, WPE_INPUT_SOURCE_MOUSE, time, modifiers,
            json_obj_get_num(event, "deltaX", 0),
            json_obj_get_num(event, "deltaY", 0),
            json_obj_get_bool(event, "precise", false),
            json_obj_get_bool(event, "stop", false), x, y);
    } else if (strcmp(kind, "key-down") == 0 || strcmp(kind, "key-up") == 0) {
        /* keycode = XKB hardware keycode (evdev+8), keyval = keysym.
         * The host owns the keymap translation; see README. */
        wpe_event = wpe_event_keyboard_new(
            strcmp(kind, "key-down") == 0 ? WPE_EVENT_KEYBOARD_KEY_DOWN
                                          : WPE_EVENT_KEYBOARD_KEY_UP,
            t->wpe_view, WPE_INPUT_SOURCE_KEYBOARD, time, modifiers,
            (guint)json_obj_get_num(event, "keycode", 0),
            (guint)json_obj_get_num(event, "keyval", 0));
    } else if (strncmp(kind, "touch-", 6) == 0) {
        WPEEventType type = strcmp(kind, "touch-down") == 0 ? WPE_EVENT_TOUCH_DOWN
                            : strcmp(kind, "touch-up") == 0 ? WPE_EVENT_TOUCH_UP
                            : strcmp(kind, "touch-cancel") == 0
                                ? WPE_EVENT_TOUCH_CANCEL
                                : WPE_EVENT_TOUCH_MOVE;
        wpe_event = wpe_event_touch_new(
            type, t->wpe_view, WPE_INPUT_SOURCE_TOUCHSCREEN, time, modifiers,
            (guint32)json_obj_get_num(event, "sequenceId", 0), x, y);
    }
    if (wpe_event) {
        wpe_view_event(t->wpe_view, wpe_event);
        wpe_event_unref(wpe_event);
    }
}

/* --- find ------------------------------------------------------------------- */

static void find_respond(guint matches)
{
    Tab *t = g_tab;
    if (t->find_req < 0)
        return;
    if (t->find_timeout_id) {
        g_source_remove(t->find_timeout_id);
        t->find_timeout_id = 0;
    }
    Json *r = json_new_obj();
    json_obj_set(r, "matches", json_new_num(matches));
    json_obj_set(r, "active", json_new_num(matches ? 1 : 0));
    respond(t->find_req, r, NULL);
    t->find_req = -1;
}

static void on_counted_matches(WebKitFindController *controller, guint matches,
                               gpointer data)
{
    (void)controller;
    (void)data;
    find_respond(matches);
}
static gboolean on_find_timeout(gpointer data)
{
    (void)data;
    g_tab->find_timeout_id = 0;
    find_respond(0);
    return G_SOURCE_REMOVE;
}

/* --- supervisor commands ------------------------------------------------------ */

static void apply_size(void)
{
    Tab *t = g_tab;
    WPEToplevel *toplevel = wpe_view_get_toplevel(t->wpe_view);
    if (toplevel) {
        wpe_toplevel_resize(toplevel, t->width, t->height);
        wpe_toplevel_scale_changed(toplevel, t->scale);
    }
    wpe_view_resized(t->wpe_view, t->width, t->height);
}

static void handle_command(Json *cmd)
{
    Tab *t = g_tab;
    const char *name = json_obj_get_str(cmd, "cmd", "");
    long req = (long)json_obj_get_num(cmd, "req", -1);

    if (strcmp(name, "close") == 0) {
        g_main_loop_quit(t->loop);
    } else if (strcmp(name, "init") == 0) {
        Json *permissions = json_obj_get(cmd, "permissions");
        if (permissions)
            t->permissions = json_clone(permissions);
        t->width = (int)json_obj_get_num(cmd, "width", t->width);
        t->height = (int)json_obj_get_num(cmd, "height", t->height);
        t->scale = json_obj_get_num(cmd, "scale", t->scale);
        apply_size();
        webkit_web_view_set_zoom_level(
            t->view, webd_clamp_zoom(json_obj_get_num(cmd, "zoom", 1)));
        /* Headless views must be mapped or painting suspends:
         * size first, then toggle visible. */
        wpe_view_set_visible(t->wpe_view, FALSE);
        wpe_view_set_visible(t->wpe_view, TRUE);
        wpe_view_focus_in(t->wpe_view);
        push_state(true);
    } else if (strcmp(name, "navigate") == 0) {
        const char *url = json_obj_get_str(cmd, "url", "");
        fprintf(stderr, "sevyn-webd tab %s: navigate %s\n", t->id, url);
        fflush(stderr);
        if (webd_is_blank_url(url)) {
            webkit_web_view_load_uri(t->view, "about:blank");
        } else if (!t->filter_ready && !t->filter_failed && !t->load_finished &&
                   !webkit_web_view_get_uri(t->view)) {
            /* First navigation waits for the tracker filter so the
             * first page is blocked too (3s timeout fallback). */
            free(t->pending_url);
            t->pending_url = strdup(url);
            maybe_navigate_pending();
        } else {
            webkit_web_view_load_uri(t->view, url);
        }
    } else if (strcmp(name, "back") == 0) {
        webkit_web_view_go_back(t->view);
    } else if (strcmp(name, "forward") == 0) {
        webkit_web_view_go_forward(t->view);
    } else if (strcmp(name, "reload") == 0) {
        webkit_web_view_reload(t->view);
    } else if (strcmp(name, "stop") == 0) {
        webkit_web_view_stop_loading(t->view);
        push_state(true);
    } else if (strcmp(name, "zoom") == 0) {
        webkit_web_view_set_zoom_level(
            t->view, webd_clamp_zoom(json_obj_get_num(cmd, "zoom", 1)));
        push_state(true);
    } else if (strcmp(name, "resize") == 0) {
        t->width = (int)json_obj_get_num(cmd, "width", t->width);
        t->height = (int)json_obj_get_num(cmd, "height", t->height);
        t->scale = json_obj_get_num(cmd, "scale", t->scale);
        if (t->scale <= 0)
            t->scale = 1;
        apply_size();
    } else if (strcmp(name, "repaint") == 0) {
        /* A same-size resize is the repaint nudge available on the
         * headless platform; static pages otherwise render once. */
        apply_size();
    } else if (strcmp(name, "focus") == 0) {
        if (json_obj_get_bool(cmd, "focused", true))
            wpe_view_focus_in(t->wpe_view);
        else
            wpe_view_focus_out(t->wpe_view);
    } else if (strcmp(name, "input") == 0) {
        Json *event = json_obj_get(cmd, "event");
        if (event && event->type == JSON_OBJ)
            handle_input(event);
    } else if (strcmp(name, "release") == 0) {
        release_frame((long)json_obj_get_num(cmd, "seq", -1));
    } else if (strcmp(name, "permission") == 0) {
        apply_permission_decision(json_obj_get_str(cmd, "host", ""),
                                  json_obj_get_str(cmd, "permission", ""),
                                  json_obj_get_bool(cmd, "granted", false));
    } else if (strcmp(name, "download-cancel") == 0) {
        WebKitDownload *download = g_hash_table_lookup(
            t->downloads, json_obj_get_str(cmd, "id", ""));
        if (download)
            webkit_download_cancel(download);
    } else if (strcmp(name, "file-chooser-resolve") == 0) {
        resolve_file_chooser(json_obj_get_str(cmd, "id", NULL),
                             json_obj_get(cmd, "files"));
    } else if (strcmp(name, "find") == 0) {
        const char *text = json_obj_get_str(cmd, "text", "");
        WebKitFindController *controller =
            webkit_web_view_get_find_controller(t->view);
        if (!*text) {
            webkit_find_controller_search_finish(controller);
            Json *r = json_new_obj();
            json_obj_set(r, "matches", json_new_num(0));
            json_obj_set(r, "active", json_new_num(0));
            respond(req, r, NULL);
        } else {
            t->find_req = req;
            guint32 options = WEBKIT_FIND_OPTIONS_CASE_INSENSITIVE |
                              WEBKIT_FIND_OPTIONS_WRAP_AROUND;
            webkit_find_controller_search(controller, text, options, 1000);
            webkit_find_controller_count_matches(controller, text, options, 1000);
            t->find_timeout_id = g_timeout_add(2500, on_find_timeout, NULL);
        }
    } else if (strcmp(name, "reader") == 0) {
        char *script = g_strdup_printf(READER_JS, req);
        eval_js(script);
        g_free(script);
    } else if (strcmp(name, "exit-fullscreen") == 0) {
        /* Esc/compositor exit sync: the window already left
         * fullscreen host-side; tell the page so its element
         * state (and YouTube's controls) agree. */
        eval_js("if(document.fullscreenElement)"
                "document.exitFullscreen().catch(function(){});");
    } else if (strcmp(name, "passkey-resolve") == 0) {
        /* Consent prompt answered: hand the credential (or error)
         * JSON to the bridge promise in the page. The id is
         * bridge-generated (pk-<ts>-<seq>-<rand>); still, only
         * pass it through when it is plain [A-Za-z0-9-]. */
        const char *id = json_obj_get_str(cmd, "id", "");
        Json *result = json_obj_get(cmd, "result");
        bool id_ok = *id != '\0';
        for (const char *q = id; *q; q++)
            id_ok = id_ok && ((*q >= 'a' && *q <= 'z') ||
                              (*q >= 'A' && *q <= 'Z') ||
                              (*q >= '0' && *q <= '9') || *q == '-');
        if (id_ok && result) {
            char *result_json = json_stringify(result);
            char *script = g_strdup_printf(
                "window.__sevynPasskeyResolve&&"
                "window.__sevynPasskeyResolve(\"%s\",%s)",
                id, result_json);
            eval_js(script);
            g_free(script);
            free(result_json);
        }
    } else if (strcmp(name, "pwa-manifest") == 0) {
        char *script = g_strdup_printf(
            PWA_JS, req,
            json_obj_get_bool(cmd, "icon", false) ? "true" : "false");
        eval_js(script);
        g_free(script);
    }
}

static gboolean on_supervisor_readable(GIOChannel *channel, GIOCondition condition,
                                       gpointer data)
{
    (void)channel;
    (void)data;
    if (condition & (G_IO_HUP | G_IO_ERR)) {
        fprintf(stderr, "sevyn-webd tab %s: supervisor channel HUP/ERR\n",
                g_tab->id);
        fflush(stderr);
        g_main_loop_quit(g_tab->loop);   /* supervisor gone */
        return G_SOURCE_REMOVE;
    }
    for (;;) {
        errno = 0;
        char *text = webd_recv_packet(SUPERVISOR_FD, NULL, NULL);
        if (!text) {
            if (errno == EAGAIN || errno == EWOULDBLOCK)
                return G_SOURCE_CONTINUE;
            g_main_loop_quit(g_tab->loop);
            return G_SOURCE_REMOVE;
        }
        Json *cmd = json_parse(text);
        free(text);
        if (cmd) {
            handle_command(cmd);
            json_free(cmd);
        }
    }
}

static void on_notify(WebKitWebView *view, GParamSpec *pspec, gpointer data)
{
    (void)view;
    (void)data;
    const char *name = g_param_spec_get_name(pspec);
    bool force = strcmp(name, "title") == 0 || strcmp(name, "uri") == 0;
    push_state(force);
    /* Title often lands after load-finished; refresh the history
     * entry (supervisor collapses same-URL revisits). */
    if (strcmp(name, "title") == 0 && g_tab->load_finished)
        send_history_and_trackers();
}

/* --- main --------------------------------------------------------------------- */

int tab_process_main(int argc, char **argv)
{
    Tab *t = g_new0(Tab, 1);
    g_tab = t;
    t->id = strdup(argc > 2 ? argv[2] : "tab-?");
    t->width = 1280;
    t->height = 800;
    t->scale = 1;
    t->find_req = -1;
    t->owner = strdup("browser");
    t->state_dir = strdup("/tmp/sevyn-webd-state");
    for (int i = 3; i < argc; i++) {
        if (strcmp(argv[i], "--private") == 0)
            t->is_private = true;
        else if (strcmp(argv[i], "--width") == 0 && i + 1 < argc)
            t->width = atoi(argv[++i]);
        else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc)
            t->height = atoi(argv[++i]);
        else if (strcmp(argv[i], "--state-dir") == 0 && i + 1 < argc) {
            free(t->state_dir);
            t->state_dir = strdup(argv[++i]);
        } else if (strcmp(argv[i], "--owner") == 0 && i + 1 < argc) {
            free(t->owner);
            t->owner = strdup(argv[++i]);
        }
    }
    t->downloads = g_hash_table_new_full(g_str_hash, g_str_equal, g_free,
                                         g_object_unref);
    t->file_choosers = g_hash_table_new_full(g_str_hash, g_str_equal,
                                             g_free, NULL);
    fprintf(stderr,
            "sevyn-webd tab %s: starting pid %d uid %d gid %d "
            "private=%d owner=%s state-dir=%s drm=%s runtime=%s bus=%s\n",
            t->id, (int)getpid(), (int)getuid(), (int)getgid(),
            t->is_private, t->owner, t->state_dir,
            getenv("SEVYN_WEBD_DRM_DEVICE") ?: "(default)",
            getenv("XDG_RUNTIME_DIR") ?: "(unset)",
            getenv("DBUS_SESSION_BUS_ADDRESS") ? "set" : "(unset)");
    fflush(stderr);

    /* Headless display on the compositor's DRM device when the
     * host names one (SEVYN_WEBD_DRM_DEVICE=/dev/dri/renderD128,
     * set by init); DMA-BUF import only works when WPE and
     * Genesis share a GPU, and the default pick on a dual-GPU
     * box (GF65) can land on the wrong one. If the named device
     * fails to create/connect, fall back to the default headless
     * display instead of dying — a possibly-wrong-GPU tab that
     * still converts frames beats no tab at all. */
    GError *error = NULL;
    const char *drm_device = getenv("SEVYN_WEBD_DRM_DEVICE");
    bool display_connected = false;
    if (drm_device && *drm_device) {
        t->display = wpe_display_headless_new_for_device(drm_device, &error);
        if (t->display && wpe_display_connect(t->display, &error)) {
            display_connected = true;
            fprintf(stderr, "sevyn-webd tab %s: headless display on %s\n",
                    t->id, drm_device);
        } else {
            fprintf(stderr,
                    "sevyn-webd tab %s: headless display on %s failed: "
                    "%s (falling back to default device)\n",
                    t->id, drm_device, error ? error->message : "?");
            g_clear_error(&error);
            g_clear_object(&t->display);
            t->display = wpe_display_headless_new();
        }
    } else {
        t->display = wpe_display_headless_new();
    }
    if (!display_connected &&
        (!t->display || !wpe_display_connect(t->display, &error))) {
        fprintf(stderr, "sevyn-webd tab %s: headless display failed: %s\n",
                t->id, error ? error->message : "?");
        fflush(stderr);
        return 1;
    }
    fprintf(stderr, "sevyn-webd tab %s: display connected\n", t->id);
    fflush(stderr);

    /* Gamepads: install the sevyn-gamepadd-backed
     * WPEGamepadManager factory before the WebView exists, so
     * WebKit's GamepadProvider can never take the libmanette
     * (evdev-in-tab) fallback. See gamepad_wpe.h. */
    sevyn_gamepad_install(t->display);

    /* Network session: private = ephemeral (memory only).
     * Non-private tabs get a persistent per-owner profile:
     * Falcon ("browser") keeps the legacy profile/ + cache/ so
     * existing localStorage/IndexedDB survives; each PWA gets
     * profiles/<app-id>/ so its login cookies/storage persist
     * across restarts without sharing with other apps (and
     * without several NetworkProcesses contending on one
     * cookies.sqlite). Owner was validated by the supervisor;
     * re-validate here before using it as a path component. */
    char *cookie_file = NULL;
    if (t->is_private) {
        t->session = webkit_network_session_new_ephemeral();
    } else {
        bool owner_ok = t->owner && *t->owner &&
                        strlen(t->owner) <= 128;
        for (const char *q = t->owner; owner_ok && *q; q++)
            owner_ok = (*q >= 'a' && *q <= 'z') ||
                       (*q >= '0' && *q <= '9') || *q == '-' ||
                       *q == '.';
        if (!owner_ok || strstr(t->owner, "..")) {
            fprintf(stderr,
                    "sevyn-webd tab %s: invalid owner %s\n",
                    t->id, t->owner ? t->owner : "(null)");
            fflush(stderr);
            return 1;
        }
        char *data_dir, *cache_dir;
        if (strcmp(t->owner, "browser") == 0) {
            data_dir = g_build_filename(t->state_dir, "profile", NULL);
            cache_dir = g_build_filename(t->state_dir, "cache", NULL);
        } else {
            char *owner_dir = g_build_filename(t->state_dir, "profiles",
                                               t->owner, NULL);
            data_dir = g_build_filename(owner_dir, "profile", NULL);
            cache_dir = g_build_filename(owner_dir, "cache", NULL);
            g_free(owner_dir);
        }
        g_mkdir_with_parents(data_dir, 0700);
        g_mkdir_with_parents(cache_dir, 0700);
        cookie_file = g_build_filename(data_dir, "cookies.sqlite", NULL);
        t->session = webkit_network_session_new(data_dir, cache_dir);
        fprintf(stderr,
                "sevyn-webd tab %s: persistent profile owner=%s "
                "data=%s cookies=%s\n",
                t->id, t->owner, data_dir, cookie_file);
        fflush(stderr);
        g_free(data_dir);
        g_free(cache_dir);
    }
    webkit_network_session_set_itp_enabled(t->session, TRUE);
    WebKitCookieManager *cookies =
        webkit_network_session_get_cookie_manager(t->session);
    if (cookies) {
        webkit_cookie_manager_set_accept_policy(
            cookies, WEBKIT_COOKIE_POLICY_ACCEPT_NO_THIRD_PARTY);
        /* THE login-persistence fix (GF65 2026-12-30): by
         * default WebKit does NOT store cookies persistently —
         * a profile directory alone keeps localStorage/IndexedDB
         * but login cookies lived only in NetworkProcess memory
         * and died on every app restart. Point the cookie
         * manager at an SQLite file inside the owner profile.
         * Private tabs stay ephemeral (cookie_file NULL).
         * Session cookies (no expiry) are still never persisted,
         * by WebKit design; persistent login cookies are. */
        if (cookie_file)
            webkit_cookie_manager_set_persistent_storage(
                cookies, cookie_file,
                WEBKIT_COOKIE_PERSISTENT_STORAGE_SQLITE);
    }
    g_free(cookie_file);
    const char *proxy = getenv("https_proxy");
    if (proxy && *proxy) {
        WebKitNetworkProxySettings *settings =
            webkit_network_proxy_settings_new(proxy, NULL);
        webkit_network_session_set_proxy_settings(
            t->session, WEBKIT_NETWORK_PROXY_MODE_CUSTOM, settings);
        webkit_network_proxy_settings_free(settings);
    }
    g_signal_connect(t->session, "download-started",
                     G_CALLBACK(on_download_started), NULL);

    t->content_manager = webkit_user_content_manager_new();
    webkit_user_content_manager_register_script_message_handler(
        t->content_manager, "sevyn", NULL);
    g_signal_connect(t->content_manager, "script-message-received::sevyn",
                     G_CALLBACK(on_script_message), NULL);
    /* Passkey bridge (navigator.credentials): document start, top
     * frame only — WebAuthn ceremonies are top-level, and a
     * cross-origin iframe must not mint assertions for the page. */
    WebKitUserScript *passkey_script = webkit_user_script_new(
        PASSKEY_BRIDGE_JS, WEBKIT_USER_CONTENT_INJECT_TOP_FRAME,
        WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL);
    webkit_user_content_manager_add_script(t->content_manager,
                                           passkey_script);
    webkit_user_script_unref(passkey_script);

    t->view = g_object_new(WEBKIT_TYPE_WEB_VIEW,
                           "display", t->display,
                           "network-session", t->session,
                           "user-content-manager", t->content_manager,
                           NULL);
    t->wpe_view = webkit_web_view_get_wpe_view(t->view);
    fprintf(stderr, "sevyn-webd tab %s: web view created\n", t->id);
    fflush(stderr);

    WebKitSettings *settings = webkit_web_view_get_settings(t->view);
    /* No software-compositing switch exists in WPE WebKit (the
     * hardware-acceleration policy is WebKitGTK-only). DMA-BUF
     * frames are converted to SHM in on_buffer_rendered
     * via wpe_buffer_import_to_pixels, so GPU compositing paints
     * on every GPU without forcing software rendering. */
    webkit_settings_set_enable_javascript(settings, TRUE);
    webkit_settings_set_enable_media_stream(settings, TRUE);
    webkit_settings_set_enable_webrtc(settings, TRUE);
    webkit_settings_set_enable_smooth_scrolling(settings, TRUE);
    webkit_settings_set_enable_site_specific_quirks(settings, TRUE);
    webkit_settings_set_enable_fullscreen(settings, TRUE);
    /* Honest identity: Sevyn Browser on SevynOS (util.c), no
     * Safari/Linux claim, no per-user tokens (Sevyn ID contract).
     * navigator.userAgent/platform derive from this string in
     * WebKit; UA-CH is not sent by WPE WebKit, so nothing else
     * contradicts it. */
    webkit_settings_set_user_agent(settings, webd_default_user_agent());

    g_signal_connect(t->wpe_view, "buffer-rendered",
                     G_CALLBACK(on_buffer_rendered), NULL);
    g_signal_connect(t->view, "create", G_CALLBACK(on_create), NULL);
    g_signal_connect(t->view, "decide-policy",
                     G_CALLBACK(on_decide_policy), NULL);
    g_signal_connect(t->view, "load-changed", G_CALLBACK(on_load_changed), NULL);
    g_signal_connect(t->view, "load-failed", G_CALLBACK(on_load_failed), NULL);
    g_signal_connect(t->view, "load-failed-with-tls-errors",
                     G_CALLBACK(on_load_failed_with_tls_errors), NULL);
    g_signal_connect(t->view, "resource-load-started",
                     G_CALLBACK(on_resource_load_started), NULL);
    g_signal_connect(t->view, "enter-fullscreen",
                     G_CALLBACK(on_enter_fullscreen), NULL);
    g_signal_connect(t->view, "leave-fullscreen",
                     G_CALLBACK(on_leave_fullscreen), NULL);
    g_signal_connect(t->view, "permission-request",
                     G_CALLBACK(on_permission_request), NULL);
    g_signal_connect(t->view, "run-file-chooser",
                     G_CALLBACK(on_run_file_chooser), NULL);
    g_signal_connect(t->view, "web-process-terminated",
                     G_CALLBACK(on_web_process_terminated), NULL);
    g_signal_connect(t->view, "notify::title", G_CALLBACK(on_notify), NULL);
    g_signal_connect(t->view, "notify::uri", G_CALLBACK(on_notify), NULL);
    g_signal_connect(t->view, "notify::estimated-load-progress",
                     G_CALLBACK(on_notify), NULL);
    WebKitFindController *find = webkit_web_view_get_find_controller(t->view);
    g_signal_connect(find, "counted-matches", G_CALLBACK(on_counted_matches),
                     NULL);

    compile_content_filter();
    apply_size();
    wpe_view_set_visible(t->wpe_view, TRUE);

    int flags = fcntl(SUPERVISOR_FD, F_GETFL, 0);
    fcntl(SUPERVISOR_FD, F_SETFL, flags | O_NONBLOCK);
    GIOChannel *channel = g_io_channel_unix_new(SUPERVISOR_FD);
    g_io_add_watch(channel, G_IO_IN | G_IO_HUP | G_IO_ERR,
                   on_supervisor_readable, NULL);
    g_io_channel_unref(channel);

    Json *ready = json_new_obj();
    json_obj_set(ready, "type", json_new_str("ready"));
    send_msg(ready);
    push_state(true);
    fprintf(stderr, "sevyn-webd tab %s: ready sent, entering main loop\n",
            t->id);
    fflush(stderr);

    t->loop = g_main_loop_new(NULL, FALSE);
    g_main_loop_run(t->loop);
    fprintf(stderr, "sevyn-webd tab %s: main loop exited\n", t->id);
    fflush(stderr);
    return 0;
}
