/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// What the daemon's parts share: connections, app sessions and windows, and the helpers that build protocol messages.
//
// Ownership: a connection owns its sessions; a session owns its network session, its windows and whatever its app has
// in flight (page calls, navigation decisions, scheme requests). Connections, sessions and windows are reference
// counted, because async work (reading a line, running JavaScript, a dialog) holds a reference until it finishes and
// must then find a closed object marked as such, not freed.

#pragma once

#include "host.h"

#include <wpe-node-host/module.h>

#include <json-glib/json-glib.h>

typedef struct _Connection Connection;
typedef struct _Session Session;
typedef struct _Window Window;
typedef struct _Badge Badge;

typedef enum { THEME_SYSTEM, THEME_LIGHT, THEME_DARK } ThemeSource;

struct _Connection {
    HostServer *server;      // the server it came to; NULL for the standard input and output
    gboolean closed;
    GIOStream *stream;       // the socket connection; NULL for the standard input and output
    GDataInputStream *input;
    GOutputStream *output;
    GCancellable *cancellable;
    GHashTable *sessions;    // app id -> Session*, one reference each
    Session *own;            // a host started for one app: that app, speaking the plain protocol
    GMainLoop *loop;         // a host started for one app ends with its connection
    gboolean once;           // a host started for one request: ends once it has answered it
};

struct _Session {
    Connection *connection;  // borrowed; NULL once the session has ended
    char *app;               // NULL for the app a host was started for: its messages go unwrapped
    char *name;
    WebKitNetworkSession *network;
    GHashTable *windows;     // window id -> Window*, one reference each
    ThemeSource theme;
    gint64 next_call_id;
    GHashTable *calls;       // call id -> PageCall*: the page's ipcRenderer.invoke awaiting ipc_reply
    gint64 next_decision_id;
    GHashTable *decisions;   // decision id -> WebKitPolicyDecision*
    GHashTable *schemes;     // the app's own URL schemes
    gint64 next_scheme_request;
    GHashTable *scheme_requests; // request id -> WebKitURISchemeRequest*
    gint64 next_chooser_id;
    GHashTable *choosers;    // chooser id -> WebKitFileChooserRequest*: a page's file input awaiting choose_files
    gint64 next_download_id;
    GHashTable *downloads;   // download id -> the download, until it is done
    Badge *badge;            // the count on the app's icon; NULL until it sets one
};

struct _Window {
    Session *session;        // borrowed; NULL once the window is closed
    gint64 id;
    WebKitWebView *view;
    WebKitUserContentManager *content;
    char *title;
    int width;
    int height;
    gboolean visible;
    gboolean minimized;
    gboolean maximized;
    gboolean fullscreen;
    gboolean shown_ready;
    gboolean allow_next_navigation; // set by a load the app asked for, so its own navigation is not put to it again
    gboolean toplevel_closed;       // the toplevel's close was asked once; WPE asks only once per toplevel
    // A desktop shell's window: settings for the host module, which makes its toplevel (module.c); NULL for an app's.
    JsonNode *shell;
    gboolean module_toplevel;       // the current toplevel was made by the host module
    GArray *input_region;           // WPERectangle; NULL takes the pointer everywhere, empty nowhere
};

// ============================================================================
// Reference counting (server.c, window.c)
// ============================================================================

Session *session_ref(Session *session);
void session_unref(Session *session);
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Session, session_unref)

Window *window_ref(Window *window);
void window_unref(Window *window);
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Window, window_unref)

// ============================================================================
// Messages (protocol.c)
// ============================================================================

// A host message `{ "type": type, ... }`; the caller adds members and hands the builder to finish_message.
JsonBuilder *begin_message(const char *type);
JsonNode *finish_message(JsonBuilder *builder);

// A window event `{ "type": "window_event", "window_id", "event": { "kind": kind, ... } }`; the caller adds the
// event's members and hands the builder to send_window_event.
JsonBuilder *begin_window_event(Window *window, const char *kind);
void send_window_event(Window *window, JsonBuilder *builder);
// An event with no members, or one string member.
void send_simple_event(Window *window, const char *kind, const char *member, const char *value);

// Sends a message to the session's app, taking it. Nothing is sent once the session has ended.
void send_to_app(Session *session, JsonNode *message);
// Answers a request: with result (taken; NULL for none) or, when error is set, with that error.
void send_response(Session *session, gint64 request_id, JsonNode *result, const char *error);

// Writes one JSON line to a connection; a connection that cannot be written to is closed.
void connection_write(Connection *connection, JsonNode *root);

const char *string_member(JsonObject *object, const char *name);
gint64 int_member(JsonObject *object, const char *name, gint64 fallback);
gboolean bool_member(JsonObject *object, const char *name, gboolean fallback);
JsonObject *object_member(JsonObject *object, const char *name);
JsonArray *array_member(JsonObject *object, const char *name);

// A hash table keyed by gint64 values it owns.
GHashTable *int64_table_new(GDestroyNotify value_free);
gint64 *int64_key(gint64 value);

// ============================================================================
// Sessions (server.c)
// ============================================================================

// Ends a connection and every session on it.
void host_connection_close(Connection *connection);

// Calls func on every session of every connection, for news every app hears, such as a theme or screen change.
void foreach_session(void (*func)(Session *session, gpointer data), gpointer data);

// ============================================================================
// Windows (window.c)
// ============================================================================

void create_window(Session *session, JsonObject *message);
// A new toplevel for a session's window (NULL for one of the host's own, such as a message box): the host module's
// for a window with shell settings, otherwise an ordinary one with the app's id where WPE supports it.
WPEToplevel *new_toplevel(WPEDisplay *display, Session *session, Window *window);
void window_command(Session *session, JsonObject *message);
// Ends a window: no more events, its view and toplevel released, `closed` sent when announce is set.
void window_close(Window *window, gboolean announce);
// The window a view belongs to, or NULL.
Window *window_for_view(WebKitWebView *view);
void report_state(Window *window);

void page_call_free(gpointer call);
void answer_page(Session *session, gint64 call_id, const char *reply);
void settle_decision(Session *session, gint64 decision_id, gboolean allow);
// Ends what a session has in flight: page calls get an error, decisions are refused.
void session_drop_pending(Session *session);

// Runs code in the page as Electron's executeJavaScript does and answers request_id with its value.
void run_javascript(Window *window, const char *code, gint64 request_id);

// ============================================================================
// File inputs and downloads (files.c)
// ============================================================================

// A page's file input: put to the app, which answers with files_choose.
gboolean files_run_chooser(WebKitWebView *view, WebKitFileChooserRequest *request, Window *window);
// The app's answer: the files chosen, or NULL or none for a cancelled dialog.
void files_choose(Session *session, gint64 chooser_id, JsonArray *paths);
// A download in the session's network session, put to the app.
void files_download_started(WebKitNetworkSession *network, WebKitDownload *download, Session *session);
void files_download_command(Session *session, gint64 download_id, JsonObject *command);
// The downloads table's value destructor; cancels a download still running.
void download_free(gpointer download);

// ============================================================================
// Requests (requests.c)
// ============================================================================

void handle_request(Session *session, JsonObject *message);

// ============================================================================
// URL schemes (schemes.c)
// ============================================================================

void register_scheme(Session *session, const char *scheme, gboolean secure, gboolean cors);
void answer_scheme_request(Session *session, gint64 request_id, JsonObject *reply);
void session_drop_scheme_requests(Session *session);

// ============================================================================
// The desktop: its session bus, displays and theme (desktop.c)
// ============================================================================

void desktop_start(void);
gboolean has_session_bus(void);
// A session bus connection of its own, which the bus tells apart from the daemon's others; NULL with error set.
GDBusConnection *new_bus_connection(GError **error);
JsonNode *list_displays(void);
gboolean desktop_system_dark(void);
void set_session_theme(Session *session, ThemeSource theme);
// The app whose window was focused last decides the light or dark look, which WPE keeps for the whole process.
void follow_focus(Session *session);
void forget_session_theme(Session *session);

// ============================================================================
// The host module (module.c)
// ============================================================================

gboolean module_load(const char *path, GError **error);
gboolean module_loaded(void);
// NULL when no module is loaded or it makes no toplevel for these settings.
WPEToplevel *module_create_toplevel(WPEDisplay *display, const char *app_id, JsonObject *shell, int width, int height);
// FALSE when the toplevel has to be made again.
gboolean module_update_toplevel(WPEToplevel *toplevel, JsonObject *shell, int width, int height);
// Before the daemon drops a toplevel the module made.
void module_release_toplevel(WPEToplevel *toplevel);
JsonNode *module_request(const char *app_id, JsonObject *request, GError **error);
void module_app_detached(const char *app_id);

// ============================================================================
// The desktop's tray, docks and power (tray.c, badge.c, power.c)
// ============================================================================

JsonNode *set_tray(Session *session, JsonObject *spec, GError **error);
void remove_tray(Session *session, gint64 id);
void trays_session_ended(Session *session);

// The count on the app's icon, 0 for none; FALSE with error set when it cannot be sent.
gboolean set_badge(Session *session, const char *desktop_file, gint64 count, GError **error);
void badge_session_ended(Session *session);

void power_start(void);
// The power state's members (on_battery, locked, idle, idle_since_us), added to a message being built.
void add_power_state(JsonBuilder *builder);

// Forgets the session's notifications, so the desktop's later word of them goes nowhere (requests.c).
void notifications_session_ended(Session *session);
