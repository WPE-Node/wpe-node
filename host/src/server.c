// The socket, its connections, each connection's app sessions and each session's windows.
//
// Ownership: the server owns its connections; a connection owns its sessions; a session owns its network session and
// windows. Connections and windows are reference counted, because async work (reading a line, running JavaScript)
// holds a reference until it finishes, and must find a closed connection or window marked as such, not freed.

#include "host.h"

#include <glib/gstdio.h>
#include <string.h>
#include <sys/un.h>
#include <unistd.h>

typedef struct _Connection Connection;
typedef struct _Session Session;
typedef struct _Window Window;

struct _HostServer {
    char *path;
    GSocketService *service;
    GPtrArray *connections; // Connection*, one reference each
};

struct _Connection {
    HostServer *server; // NULL once the connection is closed
    GSocketConnection *socket;
    GDataInputStream *input;
    GOutputStream *output;
    GCancellable *cancellable;
    GHashTable *sessions; // app id -> Session*
};

struct _Session {
    Connection *connection; // borrowed: the connection owns the session
    char *app;
    char *name;
    WebKitNetworkSession *network;
    GHashTable *windows; // window id -> Window*, one reference each
};

struct _Window {
    Session *session; // borrowed; NULL once the window is closed
    gint64 id;
    WebKitWebView *view;
};

static void connection_close(Connection *connection);
static void read_next_line(Connection *connection);

// ============================================================================
// Reference counting
// ============================================================================

static void connection_clear(Connection *connection) {
    g_clear_object(&connection->cancellable);
    g_clear_object(&connection->input);
    g_clear_object(&connection->socket);
    g_clear_pointer(&connection->sessions, g_hash_table_unref);
}

static Connection *connection_ref(Connection *connection) { return g_rc_box_acquire(connection); }
static void connection_unref(Connection *connection) { g_rc_box_release_full(connection, (GDestroyNotify)connection_clear); }
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Connection, connection_unref)

static void window_clear(Window *window) { g_clear_object(&window->view); }
static Window *window_ref(Window *window) { return g_rc_box_acquire(window); }
static void window_unref(Window *window) { g_rc_box_release_full(window, (GDestroyNotify)window_clear); }
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Window, window_unref)

// ============================================================================
// Sending
// ============================================================================

// Writes `{ "app": app, "message": message }` and a newline, taking message. A connection that can no longer be
// written to is closed.
static void send_message(Connection *connection, const char *app, JsonNode *message) {
    g_autoptr(JsonNode) owned = message;
    if (!connection->server)
        return;
    g_autoptr(JsonBuilder) builder = json_builder_new();
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "app");
    json_builder_add_string_value(builder, app);
    json_builder_set_member_name(builder, "message");
    json_builder_add_value(builder, g_steal_pointer(&owned));
    json_builder_end_object(builder);

    g_autoptr(JsonNode) root = json_builder_get_root(builder);
    g_autoptr(JsonGenerator) generator = json_generator_new();
    json_generator_set_root(generator, root);
    gsize length = 0;
    g_autofree char *text = json_generator_to_data(generator, &length);
    g_autofree char *line = g_strconcat(text, "\n", NULL);

    g_autoptr(GError) error = NULL;
    if (!g_output_stream_write_all(connection->output, line, length + 1, NULL, connection->cancellable, &error)) {
        g_debug("Closing a connection that cannot be written to: %s", error->message);
        connection_close(connection);
    }
}

// A host message `{ "type": type, ... }`; the caller adds members and passes the builder to finish_message.
static JsonBuilder *begin_message(const char *type) {
    JsonBuilder *builder = json_builder_new();
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "type");
    json_builder_add_string_value(builder, type);
    return builder;
}

static JsonNode *finish_message(JsonBuilder *builder) {
    g_autoptr(JsonBuilder) owned = builder;
    json_builder_end_object(owned);
    return json_builder_get_root(owned);
}

// `{ "type": "window_event", "window_id": id, "event": { "kind": kind, <string member> } }`; member may be NULL.
static void send_window_event(Window *window, const char *kind, const char *member, const char *value) {
    if (!window->session)
        return;
    JsonBuilder *builder = begin_message("window_event");
    json_builder_set_member_name(builder, "window_id");
    json_builder_add_int_value(builder, window->id);
    json_builder_set_member_name(builder, "event");
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "kind");
    json_builder_add_string_value(builder, kind);
    if (member) {
        json_builder_set_member_name(builder, member);
        json_builder_add_string_value(builder, value ? value : "");
    }
    json_builder_end_object(builder);
    send_message(window->session->connection, window->session->app, finish_message(builder));
}

static void send_response(Session *session, gint64 request_id, JsonNode *result, const char *error_message) {
    JsonBuilder *builder = begin_message("response");
    json_builder_set_member_name(builder, "request_id");
    json_builder_add_int_value(builder, request_id);
    json_builder_set_member_name(builder, "ok");
    json_builder_add_boolean_value(builder, error_message == NULL);
    if (error_message) {
        json_builder_set_member_name(builder, "error");
        json_builder_add_string_value(builder, error_message);
    } else if (result) {
        json_builder_set_member_name(builder, "result");
        json_builder_add_value(builder, result);
        result = NULL;
    }
    if (result)
        json_node_unref(result);
    send_message(session->connection, session->app, finish_message(builder));
}

// ============================================================================
// Windows
// ============================================================================

static void on_load_changed(WebKitWebView *view, WebKitLoadEvent event, Window *window) {
    if (event == WEBKIT_LOAD_FINISHED)
        send_window_event(window, "did_finish_load", "url", webkit_web_view_get_uri(view));
}

static gboolean on_load_failed(WebKitWebView *view, WebKitLoadEvent event, const char *uri, GError *error, Window *window) {
    (void)view;
    (void)event;
    if (!window->session)
        return FALSE;
    JsonBuilder *builder = begin_message("window_event");
    json_builder_set_member_name(builder, "window_id");
    json_builder_add_int_value(builder, window->id);
    json_builder_set_member_name(builder, "event");
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "kind");
    json_builder_add_string_value(builder, "did_fail_load");
    json_builder_set_member_name(builder, "url");
    json_builder_add_string_value(builder, uri ? uri : "");
    json_builder_set_member_name(builder, "error");
    json_builder_add_string_value(builder, error ? error->message : "");
    json_builder_end_object(builder);
    send_message(window->session->connection, window->session->app, finish_message(builder));
    return FALSE;
}

static void on_title(WebKitWebView *view, GParamSpec *spec, Window *window) {
    (void)spec;
    send_window_event(window, "title", "title", webkit_web_view_get_title(view));
}

static void on_uri(WebKitWebView *view, GParamSpec *spec, Window *window) {
    (void)spec;
    send_window_event(window, "url", "url", webkit_web_view_get_uri(view));
}

static void on_web_process_terminated(WebKitWebView *view, WebKitWebProcessTerminationReason reason, Window *window) {
    (void)view;
    send_window_event(window, "render_process_gone", "reason",
                      reason == WEBKIT_WEB_PROCESS_CRASHED ? "crashed" : reason == WEBKIT_WEB_PROCESS_EXCEEDED_MEMORY_LIMIT ? "oom" : "killed");
}

// Ends a window: no more events, its view released, and `closed` sent. The session's table drops its reference.
static void window_close(Window *window, gboolean announce) {
    if (!window->session)
        return;
    if (announce)
        send_window_event(window, "closed", NULL, NULL);
    // A failed send closes the connection, which ends this window's session and the window with it.
    if (!window->session)
        return;
    g_signal_handlers_disconnect_by_data(window->view, window);
    Session *session = window->session;
    window->session = NULL;
    g_hash_table_remove(session->windows, &window->id);
}

// The page called window.close().
static void on_close(WebKitWebView *view, Window *window) {
    (void)view;
    g_autoptr(Window) held = window_ref(window);
    window_close(window, TRUE);
}

static const char *string_member(JsonObject *object, const char *name) {
    JsonNode *node = object ? json_object_get_member(object, name) : NULL;
    return node && JSON_NODE_HOLDS_VALUE(node) && json_node_get_value_type(node) == G_TYPE_STRING ? json_node_get_string(node) : NULL;
}

static gint64 int_member(JsonObject *object, const char *name, gint64 fallback) {
    JsonNode *node = object ? json_object_get_member(object, name) : NULL;
    return node && JSON_NODE_HOLDS_VALUE(node) && json_node_get_value_type(node) != G_TYPE_STRING ? json_node_get_int(node) : fallback;
}

static JsonObject *object_member(JsonObject *object, const char *name) {
    JsonNode *node = object ? json_object_get_member(object, name) : NULL;
    return node && JSON_NODE_HOLDS_OBJECT(node) ? json_node_get_object(node) : NULL;
}

static void set_title(Window *window, const char *title) {
    WPEView *view = webkit_web_view_get_wpe_view(window->view);
    WPEToplevel *toplevel = view ? wpe_view_get_toplevel(view) : NULL;
    if (toplevel && title)
        wpe_toplevel_set_title(toplevel, title);
}

static void create_window(Session *session, JsonObject *message) {
    gint64 id = int_member(message, "window_id", -1);
    JsonObject *settings = object_member(message, "settings");
    if (id < 0 || g_hash_table_contains(session->windows, &id)) {
        g_warning("%s: create_window without a new window id", session->app);
        return;
    }

    Window *window = g_rc_box_new0(Window);
    window->session = session;
    window->id = id;
    window->view = WEBKIT_WEB_VIEW(g_object_ref_sink(g_object_new(WEBKIT_TYPE_WEB_VIEW, "network-session", session->network, NULL)));
    g_signal_connect(window->view, "load-changed", G_CALLBACK(on_load_changed), window);
    g_signal_connect(window->view, "load-failed", G_CALLBACK(on_load_failed), window);
    g_signal_connect(window->view, "notify::title", G_CALLBACK(on_title), window);
    g_signal_connect(window->view, "notify::uri", G_CALLBACK(on_uri), window);
    g_signal_connect(window->view, "web-process-terminated", G_CALLBACK(on_web_process_terminated), window);
    g_signal_connect(window->view, "close", G_CALLBACK(on_close), window);

    set_title(window, string_member(settings, "title"));
    WPEView *view = webkit_web_view_get_wpe_view(window->view);
    WPEToplevel *toplevel = view ? wpe_view_get_toplevel(view) : NULL;
    gint64 width = int_member(settings, "width", 800), height = int_member(settings, "height", 600);
    if (toplevel && width > 0 && height > 0)
        wpe_toplevel_resize(toplevel, (int)width, (int)height);

    g_hash_table_insert(session->windows, &window->id, window);
}

static void window_command(Session *session, JsonObject *message) {
    gint64 id = int_member(message, "window_id", -1);
    JsonObject *command = object_member(message, "command");
    Window *window = g_hash_table_lookup(session->windows, &id);
    const char *kind = string_member(command, "kind");
    if (!window || !kind)
        return;

    if (g_str_equal(kind, "load_url")) {
        const char *url = string_member(command, "url");
        if (url)
            webkit_web_view_load_uri(window->view, url);
    } else if (g_str_equal(kind, "reload")) {
        webkit_web_view_reload(window->view);
    } else if (g_str_equal(kind, "set_title")) {
        set_title(window, string_member(command, "title"));
    } else if (g_str_equal(kind, "close") || g_str_equal(kind, "destroy")) {
        g_autoptr(Window) held = window_ref(window);
        window_close(window, TRUE);
    } else {
        g_debug("%s: window command %s is not handled yet", session->app, kind);
    }
}

typedef struct {
    Window *window;
    gint64 request_id;
} Evaluation;

static void on_evaluated(GObject *source, GAsyncResult *result, gpointer data) {
    Evaluation *evaluation = data;
    g_autoptr(Window) window = evaluation->window;
    gint64 request_id = evaluation->request_id;
    g_free(evaluation);

    g_autoptr(GError) error = NULL;
    g_autoptr(JSCValue) value = webkit_web_view_evaluate_javascript_finish(WEBKIT_WEB_VIEW(source), result, &error);
    if (!window->session)
        return; // the window closed while the script ran
    if (!value) {
        send_response(window->session, request_id, NULL, error ? error->message : "The script failed");
        return;
    }

    // undefined and functions have no JSON form, and answer with no result, as Electron's undefined does.
    g_autofree char *json = jsc_value_is_undefined(value) ? NULL : jsc_value_to_json(value, 0);
    JsonNode *node = json ? json_from_string(json, NULL) : NULL;
    send_response(window->session, request_id, node, NULL);
}

static void handle_request(Session *session, JsonObject *message) {
    gint64 request_id = int_member(message, "request_id", -1);
    JsonObject *request = object_member(message, "request");
    const char *kind = string_member(request, "kind");
    if (request_id < 0 || !kind)
        return;

    if (g_str_equal(kind, "execute_javascript")) {
        gint64 window_id = int_member(request, "window_id", -1);
        const char *code = string_member(request, "code");
        Window *window = g_hash_table_lookup(session->windows, &window_id);
        if (!window || !code) {
            send_response(session, request_id, NULL, "No such window");
            return;
        }
        Evaluation *evaluation = g_new0(Evaluation, 1);
        evaluation->window = window_ref(window);
        evaluation->request_id = request_id;
        webkit_web_view_evaluate_javascript(window->view, code, -1, NULL, NULL, NULL, on_evaluated, evaluation);
        return;
    }

    g_autofree char *refusal = g_strdup_printf("%s is not supported by this host yet", kind);
    send_response(session, request_id, NULL, refusal);
}

// ============================================================================
// Sessions
// ============================================================================

static void session_free(Session *session) {
    // Closing a window removes it from the table, so take the windows out first.
    g_autoptr(GList) windows = g_hash_table_get_values(session->windows);
    for (GList *item = windows; item; item = item->next) {
        g_autoptr(Window) held = window_ref(item->data);
        window_close(item->data, FALSE);
    }
    g_hash_table_unref(session->windows);
    g_clear_object(&session->network);
    g_free(session->app);
    g_free(session->name);
    g_free(session);
}

// An app id becomes a folder name, so it must be a plain name.
static gboolean valid_app_id(const char *app) {
    if (!app || !*app || strlen(app) > 200 || g_str_equal(app, ".") || g_str_equal(app, ".."))
        return FALSE;
    for (const char *c = app; *c; c++)
        if (!g_ascii_isalnum(*c) && *c != '-' && *c != '_' && *c != '.')
            return FALSE;
    return TRUE;
}

static void attach(Connection *connection, JsonObject *details) {
    const char *app = string_member(details, "app");
    const char *name = string_member(details, "name");
    if (!valid_app_id(app)) {
        g_warning("Refusing to attach an app with an unusable id");
        return;
    }
    if (g_hash_table_contains(connection->sessions, app)) {
        g_warning("%s is already attached", app);
        return;
    }

    // Website data stays where an app run on its own keeps it, so an app keeps its storage whichever way it runs.
    g_autofree char *data = g_build_filename(g_get_user_data_dir(), app, NULL);
    g_autofree char *cache = g_build_filename(g_get_user_cache_dir(), app, NULL);
    Session *session = g_new0(Session, 1);
    session->connection = connection;
    session->app = g_strdup(app);
    session->name = g_strdup(name ? name : app);
    session->network = webkit_network_session_new(data, cache);
    session->windows = g_hash_table_new_full(g_int64_hash, g_int64_equal, NULL, (GDestroyNotify)window_unref);
    g_hash_table_insert(connection->sessions, session->app, session);

    JsonBuilder *builder = begin_message("ready");
    json_builder_set_member_name(builder, "displays");
    json_builder_begin_array(builder);
    json_builder_end_array(builder);
    json_builder_set_member_name(builder, "system_dark");
    json_builder_add_boolean_value(builder, FALSE);
    send_message(connection, app, finish_message(builder));
}

static void handle_app_message(Connection *connection, const char *app, JsonObject *message) {
    Session *session = app ? g_hash_table_lookup(connection->sessions, app) : NULL;
    const char *type = string_member(message, "type");
    if (!session || !type)
        return;

    if (g_str_equal(type, "create_window"))
        create_window(session, message);
    else if (g_str_equal(type, "window"))
        window_command(session, message);
    else if (g_str_equal(type, "request"))
        handle_request(session, message);
    else if (g_str_equal(type, "quit"))
        g_hash_table_remove(connection->sessions, app);
    else
        g_debug("%s: message %s is not handled yet", app, type);
}

static void handle_line(Connection *connection, const char *line) {
    g_autoptr(JsonParser) parser = json_parser_new();
    g_autoptr(GError) error = NULL;
    if (!json_parser_load_from_data(parser, line, -1, &error)) {
        g_warning("Ignoring a line that is not JSON: %s", error->message);
        return;
    }
    JsonNode *root = json_parser_get_root(parser);
    if (!root || !JSON_NODE_HOLDS_OBJECT(root))
        return;
    JsonObject *object = json_node_get_object(root);

    if (json_object_has_member(object, "attach"))
        attach(connection, object_member(object, "attach"));
    else if (json_object_has_member(object, "detach")) {
        const char *app = string_member(object, "detach");
        if (app)
            g_hash_table_remove(connection->sessions, app);
    } else
        handle_app_message(connection, string_member(object, "app"), object_member(object, "message"));
}

// ============================================================================
// Connections
// ============================================================================

// Ends every session of the connection and drops it from the server.
static void connection_close(Connection *connection) {
    HostServer *server = connection->server;
    if (!server)
        return;
    // Removing it from the server may drop the last reference while this still runs.
    g_autoptr(Connection) held = connection_ref(connection);
    connection->server = NULL;
    g_cancellable_cancel(connection->cancellable);
    g_hash_table_remove_all(connection->sessions);
    g_io_stream_close(G_IO_STREAM(connection->socket), NULL, NULL);
    g_ptr_array_remove(server->connections, connection);
}

static void on_line(GObject *source, GAsyncResult *result, gpointer data) {
    g_autoptr(Connection) connection = data;
    g_autoptr(GError) error = NULL;
    gsize length = 0;
    g_autofree char *line = g_data_input_stream_read_line_finish_utf8(G_DATA_INPUT_STREAM(source), result, &length, &error);
    if (!connection->server)
        return;
    if (!line) {
        // The other end hung up, or sent bytes that are not UTF-8.
        if (error && !g_error_matches(error, G_IO_ERROR, G_IO_ERROR_CANCELLED))
            g_debug("Closing a connection: %s", error->message);
        connection_close(connection);
        return;
    }
    if (length > 0)
        handle_line(connection, line);
    if (connection->server)
        read_next_line(connection);
}

static void read_next_line(Connection *connection) {
    g_data_input_stream_read_line_async(connection->input, G_PRIORITY_DEFAULT, connection->cancellable, on_line, connection_ref(connection));
}

// Only this user may connect: a connection can open windows and run JavaScript in them.
static gboolean from_this_user(GSocketConnection *socket) {
    g_autoptr(GError) error = NULL;
    g_autoptr(GCredentials) credentials = g_socket_get_credentials(g_socket_connection_get_socket(socket), &error);
    if (!credentials)
        return FALSE;
    uid_t user = g_credentials_get_unix_user(credentials, &error);
    return user != (uid_t)-1 && user == getuid();
}

static gboolean on_incoming(GSocketService *service, GSocketConnection *socket, GObject *source, HostServer *server) {
    (void)service;
    (void)source;
    if (!from_this_user(socket)) {
        g_warning("Refused a connection from another user");
        g_io_stream_close(G_IO_STREAM(socket), NULL, NULL);
        return TRUE;
    }

    Connection *connection = g_rc_box_new0(Connection);
    connection->server = server;
    connection->socket = g_object_ref(socket);
    connection->input = g_data_input_stream_new(g_io_stream_get_input_stream(G_IO_STREAM(socket)));
    g_data_input_stream_set_newline_type(connection->input, G_DATA_STREAM_NEWLINE_TYPE_LF);
    connection->output = g_io_stream_get_output_stream(G_IO_STREAM(socket));
    connection->cancellable = g_cancellable_new();
    connection->sessions = g_hash_table_new_full(g_str_hash, g_str_equal, NULL, (GDestroyNotify)session_free);
    g_ptr_array_add(server->connections, connection);
    read_next_line(connection);
    return TRUE;
}

// ============================================================================
// Server
// ============================================================================

HostServer *host_server_new(const char *path, GError **error) {
    // A Unix socket's path has a fixed size; a longer one would be cut short and fail with a misleading error.
    if (strlen(path) >= sizeof(((struct sockaddr_un *)NULL)->sun_path)) {
        g_set_error(error, G_IO_ERROR, G_IO_ERROR_FILENAME_TOO_LONG, "the path is longer than a Unix socket path may be (%zu bytes)",
                    sizeof(((struct sockaddr_un *)NULL)->sun_path) - 1);
        return NULL;
    }

    // A socket file left by a daemon that is gone refuses connections; one that answers belongs to a running daemon.
    if (g_file_test(path, G_FILE_TEST_EXISTS)) {
        g_autoptr(GSocketClient) client = g_socket_client_new();
        g_autoptr(GSocketAddress) address = g_unix_socket_address_new(path);
        g_autoptr(GSocketConnection) running = g_socket_client_connect(client, G_SOCKET_CONNECTABLE(address), NULL, NULL);
        if (running) {
            g_set_error(error, G_IO_ERROR, G_IO_ERROR_ADDRESS_IN_USE, "another wpe-node-host is listening there");
            return NULL;
        }
        g_unlink(path);
    }

    g_autoptr(GSocketService) service = g_socket_service_new();
    g_autoptr(GSocketAddress) address = g_unix_socket_address_new(path);
    if (!g_socket_listener_add_address(G_SOCKET_LISTENER(service), address, G_SOCKET_TYPE_STREAM, G_SOCKET_PROTOCOL_DEFAULT, NULL, NULL, error))
        return NULL;
    g_chmod(path, 0600);

    HostServer *server = g_new0(HostServer, 1);
    server->path = g_strdup(path);
    server->service = g_steal_pointer(&service);
    server->connections = g_ptr_array_new_with_free_func((GDestroyNotify)connection_unref);
    g_signal_connect(server->service, "incoming", G_CALLBACK(on_incoming), server);
    g_socket_service_start(server->service);
    return server;
}

void host_server_stop(HostServer *server) {
    if (!server->service)
        return;
    g_socket_service_stop(server->service);
    g_socket_listener_close(G_SOCKET_LISTENER(server->service));
    while (server->connections->len > 0)
        connection_close(g_ptr_array_index(server->connections, server->connections->len - 1));
    g_unlink(server->path);
}

void host_server_free(HostServer *server) {
    host_server_stop(server);
    g_clear_object(&server->service);
    g_ptr_array_unref(server->connections);
    g_free(server->path);
    g_free(server);
}
