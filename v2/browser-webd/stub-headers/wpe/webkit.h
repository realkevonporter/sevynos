/* STUB header for local syntax checking only — NOT the real
 * wpe-webkit-2.0 header. Mirrors the WebKit GLib API subset
 * sevyn-webd uses (same API family as WebKitGTK 6 / WPE 2.54).
 * The real build uses the installed prefix; see Makefile. */
#ifndef STUB_WPE_WEBKIT_H
#define STUB_WPE_WEBKIT_H

#include <gio/gio.h>
#include <glib-object.h>
#include <jsc/jsc.h>
#include <wpe/wpe-platform.h>

G_BEGIN_DECLS

typedef struct _WebKitWebView WebKitWebView;
typedef struct _WebKitSettings WebKitSettings;
typedef struct _WebKitNetworkSession WebKitNetworkSession;
typedef struct _WebKitCookieManager WebKitCookieManager;
typedef struct _WebKitUserContentManager WebKitUserContentManager;
typedef struct _WebKitUserContentFilter WebKitUserContentFilter;
typedef struct _WebKitUserContentFilterStore WebKitUserContentFilterStore;
typedef struct _WebKitFindController WebKitFindController;
typedef struct _WebKitDownload WebKitDownload;
typedef struct _WebKitURIResponse WebKitURIResponse;
typedef struct _WebKitURIRequest WebKitURIRequest;
typedef struct _WebKitWebResource WebKitWebResource;
typedef struct _WebKitPermissionRequest WebKitPermissionRequest;
typedef struct _WebKitFileChooserRequest WebKitFileChooserRequest;
typedef struct _WebKitNetworkProxySettings WebKitNetworkProxySettings;
typedef struct _WebKitPolicyDecision WebKitPolicyDecision;
typedef struct _WebKitNavigationPolicyDecision WebKitNavigationPolicyDecision;
typedef struct _WebKitNavigationAction WebKitNavigationAction;
typedef struct _WebKitWebsitePolicies WebKitWebsitePolicies;
#define WEBKIT_NAVIGATION_POLICY_DECISION(obj) ((WebKitNavigationPolicyDecision *)(obj))

typedef enum {
    WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION,
    WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION,
    WEBKIT_POLICY_DECISION_TYPE_RESPONSE
} WebKitPolicyDecisionType;

/* Policy decisions / per-navigation website policies (2.54
 * custom-user-agent property). */
WebKitNavigationAction *webkit_navigation_policy_decision_get_navigation_action(
    WebKitNavigationPolicyDecision *decision);
WebKitURIRequest *webkit_navigation_action_get_request(WebKitNavigationAction *action);
WebKitWebsitePolicies *webkit_website_policies_new_with_policies(
    const char *first_policy_name, ...);
void webkit_policy_decision_ignore(WebKitPolicyDecision *decision);
void webkit_policy_decision_use_with_policies(WebKitPolicyDecision *decision,
                                              WebKitWebsitePolicies *policies);

#define WEBKIT_TYPE_WEB_VIEW (webkit_web_view_get_type())
#define WEBKIT_WEB_VIEW(obj) ((WebKitWebView *)(obj))
GType webkit_web_view_get_type(void);

typedef enum {
    WEBKIT_LOAD_STARTED,
    WEBKIT_LOAD_REDIRECTED,
    WEBKIT_LOAD_COMMITTED,
    WEBKIT_LOAD_FINISHED
} WebKitLoadEvent;

typedef enum {
    WEBKIT_WEB_PROCESS_CRASHED,
    WEBKIT_WEB_PROCESS_EXCEEDED_MEMORY_LIMIT,
    WEBKIT_WEB_PROCESS_TERMINATED_BY_API
} WebKitWebProcessTerminationReason;

typedef enum {
    WEBKIT_COOKIE_POLICY_ACCEPT_ALWAYS,
    WEBKIT_COOKIE_POLICY_ACCEPT_NEVER,
    WEBKIT_COOKIE_POLICY_ACCEPT_NO_THIRD_PARTY
} WebKitCookieAcceptPolicy;

typedef enum {
    WEBKIT_NETWORK_PROXY_MODE_DEFAULT,
    WEBKIT_NETWORK_PROXY_MODE_NO_PROXY,
    WEBKIT_NETWORK_PROXY_MODE_CUSTOM
} WebKitNetworkProxyMode;

typedef enum {
    WEBKIT_FIND_OPTIONS_NONE = 0,
    WEBKIT_FIND_OPTIONS_CASE_INSENSITIVE = 1 << 0,
    WEBKIT_FIND_OPTIONS_AT_WORD_STARTS = 1 << 1,
    WEBKIT_FIND_OPTIONS_TREAT_MEDIAL_CAPITAL_AS_WORD_START = 1 << 2,
    WEBKIT_FIND_OPTIONS_BACKWARDS = 1 << 3,
    WEBKIT_FIND_OPTIONS_WRAP_AROUND = 1 << 4
} WebKitFindOptions;

/* WebKitWebView */
void webkit_web_view_load_uri(WebKitWebView *view, const char *uri);
const char *webkit_web_view_get_uri(WebKitWebView *view);
const char *webkit_web_view_get_title(WebKitWebView *view);
gboolean webkit_web_view_can_go_back(WebKitWebView *view);
gboolean webkit_web_view_can_go_forward(WebKitWebView *view);
void webkit_web_view_go_back(WebKitWebView *view);
void webkit_web_view_go_forward(WebKitWebView *view);
void webkit_web_view_reload(WebKitWebView *view);
void webkit_web_view_stop_loading(WebKitWebView *view);
gboolean webkit_web_view_is_loading(WebKitWebView *view);
double webkit_web_view_get_estimated_load_progress(WebKitWebView *view);
void webkit_web_view_set_zoom_level(WebKitWebView *view, double zoom);
double webkit_web_view_get_zoom_level(WebKitWebView *view);
WebKitSettings *webkit_web_view_get_settings(WebKitWebView *view);
WebKitNetworkSession *webkit_web_view_get_network_session(WebKitWebView *view);
WebKitUserContentManager *webkit_web_view_get_user_content_manager(WebKitWebView *view);
WebKitFindController *webkit_web_view_get_find_controller(WebKitWebView *view);
WPEView *webkit_web_view_get_wpe_view(WebKitWebView *view);
WPEDisplay *webkit_web_view_get_display(WebKitWebView *view);
void webkit_web_view_evaluate_javascript(WebKitWebView *view, const char *script,
                                         gssize length, const char *world_name,
                                         const char *source_uri,
                                         GCancellable *cancellable,
                                         GAsyncReadyCallback callback,
                                         gpointer user_data);
JSCValue *webkit_web_view_evaluate_javascript_finish(WebKitWebView *view,
                                                     GAsyncResult *result,
                                                     GError **error);

/* WebKitSettings */
void webkit_settings_set_enable_javascript(WebKitSettings *settings, gboolean enabled);
void webkit_settings_set_enable_developer_extras(WebKitSettings *settings, gboolean enabled);
void webkit_settings_set_enable_media_stream(WebKitSettings *settings, gboolean enabled);
void webkit_settings_set_enable_webrtc(WebKitSettings *settings, gboolean enabled);
void webkit_settings_set_user_agent(WebKitSettings *settings, const char *user_agent);
void webkit_settings_set_enable_smooth_scrolling(WebKitSettings *settings, gboolean enabled);
void webkit_settings_set_enable_site_specific_quirks(WebKitSettings *settings, gboolean enabled);
void webkit_settings_set_enable_fullscreen(WebKitSettings *settings, gboolean enabled);

/* WebKitNetworkSession / cookies / proxy */
WebKitNetworkSession *webkit_network_session_new(const char *data_directory,
                                                 const char *cache_directory);
WebKitNetworkSession *webkit_network_session_new_ephemeral(void);
WebKitCookieManager *webkit_network_session_get_cookie_manager(WebKitNetworkSession *session);
void webkit_network_session_set_itp_enabled(WebKitNetworkSession *session, gboolean enabled);
void webkit_network_session_set_proxy_settings(WebKitNetworkSession *session,
                                               WebKitNetworkProxyMode mode,
                                               WebKitNetworkProxySettings *settings);
WebKitNetworkProxySettings *webkit_network_proxy_settings_new(const char *default_proxy_uri,
                                                              const char *const *ignore_hosts);
void webkit_network_proxy_settings_free(WebKitNetworkProxySettings *settings);
void webkit_cookie_manager_set_accept_policy(WebKitCookieManager *manager,
                                             WebKitCookieAcceptPolicy policy);
typedef enum {
    WEBKIT_COOKIE_PERSISTENT_STORAGE_TEXT,
    WEBKIT_COOKIE_PERSISTENT_STORAGE_SQLITE
} WebKitCookiePersistentStorage;
void webkit_cookie_manager_set_persistent_storage(
    WebKitCookieManager *manager, const char *filename,
    WebKitCookiePersistentStorage storage);

/* User content: script messages + content filters */
WebKitUserContentManager *webkit_user_content_manager_new(void);
gboolean webkit_user_content_manager_register_script_message_handler(
    WebKitUserContentManager *manager, const char *name, const char *world_name);
void webkit_user_content_manager_add_filter(WebKitUserContentManager *manager,
                                            WebKitUserContentFilter *filter);
typedef struct _WebKitUserScript WebKitUserScript;
typedef enum {
    WEBKIT_USER_CONTENT_INJECT_ALL_FRAMES,
    WEBKIT_USER_CONTENT_INJECT_TOP_FRAME
} WebKitUserContentInjectedFrames;
typedef enum {
    WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START,
    WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_END
} WebKitUserScriptInjectionTime;
WebKitUserScript *webkit_user_script_new(
    const char *source, WebKitUserContentInjectedFrames injected_frames,
    WebKitUserScriptInjectionTime injection_time,
    const char *const *allow_list, const char *const *block_list);
void webkit_user_script_unref(WebKitUserScript *script);
void webkit_user_content_manager_add_script(
    WebKitUserContentManager *manager, WebKitUserScript *script);
WebKitUserContentFilterStore *webkit_user_content_filter_store_new(const char *storage_path);
void webkit_user_content_filter_store_save(WebKitUserContentFilterStore *store,
                                           const char *identifier, GBytes *source,
                                           GCancellable *cancellable,
                                           GAsyncReadyCallback callback,
                                           gpointer user_data);
WebKitUserContentFilter *webkit_user_content_filter_store_save_finish(
    WebKitUserContentFilterStore *store, GAsyncResult *result, GError **error);

/* Find */
void webkit_find_controller_search(WebKitFindController *controller,
                                   const char *search_text, guint32 find_options,
                                   guint max_match_count);
void webkit_find_controller_count_matches(WebKitFindController *controller,
                                          const char *search_text,
                                          guint32 find_options,
                                          guint max_match_count);
void webkit_find_controller_search_finish(WebKitFindController *controller);

/* Resources / requests / responses */
const char *webkit_web_resource_get_uri(WebKitWebResource *resource);
const char *webkit_uri_request_get_uri(WebKitURIRequest *request);
const char *webkit_uri_response_get_uri(WebKitURIResponse *response);
guint64 webkit_uri_response_get_content_length(WebKitURIResponse *response);
const char *webkit_uri_response_get_suggested_filename(WebKitURIResponse *response);

/* Downloads */
WebKitURIResponse *webkit_download_get_response(WebKitDownload *download);
WebKitURIRequest *webkit_download_get_request(WebKitDownload *download);
void webkit_download_set_destination(WebKitDownload *download, const char *destination);
const char *webkit_download_get_destination(WebKitDownload *download);
void webkit_download_cancel(WebKitDownload *download);
double webkit_download_get_estimated_progress(WebKitDownload *download);
guint64 webkit_download_get_received_data_length(WebKitDownload *download);

/* Permissions */
void webkit_permission_request_allow(WebKitPermissionRequest *request);
void webkit_permission_request_deny(WebKitPermissionRequest *request);

/* File chooser ("run-file-chooser" on WebKitWebView): the embedder
 * holds the request, then answers with select_files (NULL-terminated
 * absolute paths) or cancel. get_mime_types returns the accept list
 * (MIME types and/or ".ext" entries), NULL-terminated, or NULL. */
const gchar *const *webkit_file_chooser_request_get_mime_types(
    WebKitFileChooserRequest *request);
gboolean webkit_file_chooser_request_get_select_multiple(
    WebKitFileChooserRequest *request);
void webkit_file_chooser_request_select_files(
    WebKitFileChooserRequest *request, const gchar *const *files);
void webkit_file_chooser_request_cancel(WebKitFileChooserRequest *request);

G_END_DECLS
#endif
