/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The socket, its connections, the standard input and output of a host started for one app, each connection's app
// sessions, and the dispatch of every line an app sends.

#include "daemon.h"

#include <glib/gstdio.h>
#include <gio/gunixinputstream.h>
#include <gio/gunixoutputstream.h>
#include <string.h>
#include <sys/un.h>
#include <unistd.h>

struct _HostServer {
    char *path;
    GSocketService *service;
    GPtrArray *connections; // Connection*, one reference each
};

// Every open connection, socket or standard input and output, for news every app hears.
static GPtrArray *all_connections = NULL;

static void read_next_line(Connection *connection);

// ============================================================================
// Reference counting
// ============================================================================

static void connection_clear(Connection *connection) {
    g_clear_object(&connection->cancellable);
    g_clear_object(&connection->input);
    g_clear_object(&connection->output);
    g_clear_object(&connection->stream);
    g_clear_pointer(&connection->sessions, g_hash_table_unref);
    g_clear_pointer(&connection->loop, g_main_loop_unref);
}

static Connection *connection_ref(Connection *connection) { return g_rc_box_acquire(connection); }
static void connection_unref(Connection *connection) { g_rc_box_release_full(connection, (GDestroyNotify)connection_clear); }
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Connection, connection_unref)

static void session_clear(Session *session) {
    g_clear_pointer(&session->windows, g_hash_table_unref);
    g_clear_pointer(&session->calls, g_hash_table_unref);
    g_clear_pointer(&session->decisions, g_hash_table_unref);
    g_clear_pointer(&session->schemes, g_hash_table_unref);
    g_clear_pointer(&session->scheme_requests, g_hash_table_unref);
    g_clear_pointer(&session->choosers, g_hash_table_unref);
    g_clear_pointer(&session->downloads, g_hash_table_unref);
    g_clear_object(&session->network);
    g_free(session->app);
    g_free(session->name);
}

Session *session_ref(Session *session) { return g_rc_box_acquire(session); }
void session_unref(Session *session) { g_rc_box_release_full(session, (GDestroyNotify)session_clear); }

// ============================================================================
// Sessions
// ============================================================================

// An app's session: its own network session, so its cookies and storage are its own, kept where WebKit keeps them for
// a program named after the app, so the app keeps its storage whichever way it runs.
static Session *session_new(Connection *connection, const char *app, const char *id, const char *name) {
    g_autofree char *data = g_build_filename(g_get_user_data_dir(), id, NULL);
    g_autofree char *cache = g_build_filename(g_get_user_cache_dir(), id, NULL);
    Session *session = g_rc_box_new0(Session);
    session->connection = connection;
    session->app = g_strdup(app);
    session->name = g_strdup(name ? name : id);
    session->network = webkit_network_session_new(data, cache);
    session->windows = g_hash_table_new_full(g_int64_hash, g_int64_equal, NULL, (GDestroyNotify)window_unref);
    session->theme = THEME_SYSTEM;
    session->next_call_id = 1;
    session->next_decision_id = 1;
    session->next_scheme_request = 1;
    session->schemes = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, NULL);
    session->calls = int64_table_new(page_call_free);
    session->decisions = int64_table_new(g_object_unref);
    session->scheme_requests = int64_table_new(g_object_unref);
    session->next_chooser_id = 1;
    session->choosers = int64_table_new(g_object_unref);
    session->next_download_id = 1;
    session->downloads = int64_table_new(download_free);
    g_signal_connect(session->network, "download-started", G_CALLBACK(files_download_started), session);
    return session;
}

// Ends a session: its windows close without a word, what it has in flight is refused, and nothing more is sent.
static void session_end(Session *session) {
    if (!session->connection)
        return;
    g_autoptr(Session) held = session_ref(session);
    g_autoptr(GList) windows = g_hash_table_get_values(session->windows);
    for (GList *item = windows; item; item = item->next) {
        g_autoptr(Window) window = window_ref(item->data);
        window_close(window, FALSE);
    }
    g_signal_handlers_disconnect_by_data(session->network, session);
    session_drop_pending(session);
    session_drop_scheme_requests(session);
    forget_session_theme(session);
    trays_session_ended(session);
    badge_session_ended(session);
    notifications_session_ended(session);
    session->connection = NULL;
    module_app_detached(session->app ? session->app : g_get_prgname());
}

static void session_end_and_unref(Session *session) {
    session_end(session);
    session_unref(session);
}

static void send_ready(Session *session) {
    JsonBuilder *builder = begin_message("ready");
    json_builder_set_member_name(builder, "displays");
    json_builder_add_value(builder, list_displays());
    json_builder_set_member_name(builder, "system_dark");
    json_builder_add_boolean_value(builder, desktop_system_dark());
    json_builder_set_member_name(builder, "power");
    json_builder_begin_object(builder);
    add_power_state(builder);
    json_builder_end_object(builder);
    send_to_app(session, finish_message(builder));
}

// An app id becomes a folder name, so it must be one name: no slashes, no control characters, not . or ... Spaces are
// fine, since an app's id is its product name, which names its folder when it runs on its own.
static gboolean valid_app_id(const char *app) {
    if (!app || !*app || strlen(app) > 200 || g_str_equal(app, ".") || g_str_equal(app, "..") || !g_utf8_validate(app, -1, NULL))
        return FALSE;
    for (const char *c = app; *c; c++)
        if (*c == '/' || g_ascii_iscntrl(*c))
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
    Session *session = session_new(connection, app, app, name);
    g_hash_table_insert(connection->sessions, session->app, session);
    send_ready(session);
}

void foreach_session(void (*func)(Session *session, gpointer data), gpointer data) {
    if (!all_connections)
        return;
    // A send that fails closes its connection, which drops it from the list, so walk a copy.
    g_autoptr(GPtrArray) connections = g_ptr_array_new_full(all_connections->len, (GDestroyNotify)connection_unref);
    for (guint index = 0; index < all_connections->len; index++)
        g_ptr_array_add(connections, connection_ref(g_ptr_array_index(all_connections, index)));
    for (guint index = 0; index < connections->len; index++) {
        Connection *connection = g_ptr_array_index(connections, index);
        if (connection->closed)
            continue;
        if (connection->own)
            func(connection->own, data);
        g_autoptr(GList) sessions = g_hash_table_get_values(connection->sessions);
        for (GList *item = sessions; item; item = item->next) {
            g_autoptr(Session) session = session_ref(item->data);
            if (session->connection)
                func(session, data);
        }
    }
}

// ============================================================================
// Messages
// ============================================================================

static void handle_app_message(Session *session, JsonObject *message) {
    const char *type = string_member(message, "type");
    if (!session || !session->connection || !type)
        return;
    g_autoptr(Session) held = session_ref(session);

    if (g_str_equal(type, "create_window"))
        create_window(session, message);
    else if (g_str_equal(type, "window"))
        window_command(session, message);
    else if (g_str_equal(type, "request"))
        handle_request(session, message);
    else if (g_str_equal(type, "ipc_reply"))
        answer_page(session, int_member(message, "call_id", -1), string_member(message, "reply"));
    else if (g_str_equal(type, "choose_files"))
        files_choose(session, int_member(message, "chooser_id", -1), array_member(message, "paths"));
    else if (g_str_equal(type, "download"))
        files_download_command(session, int_member(message, "download_id", -1), object_member(message, "command"));
    else if (g_str_equal(type, "decide"))
        settle_decision(session, int_member(message, "decision_id", -1), bool_member(message, "allow", FALSE));
    else if (g_str_equal(type, "register_scheme"))
        register_scheme(session, string_member(message, "scheme"), bool_member(message, "secure", FALSE), bool_member(message, "cors", FALSE));
    else if (g_str_equal(type, "scheme_reply"))
        answer_scheme_request(session, int_member(message, "request_id", -1), object_member(message, "reply"));
    else if (g_str_equal(type, "set_theme")) {
        const char *source = string_member(message, "source");
        set_session_theme(session, g_strcmp0(source, "dark") == 0 ? THEME_DARK : g_strcmp0(source, "light") == 0 ? THEME_LIGHT : THEME_SYSTEM);
    } else if (g_str_equal(type, "quit")) {
        Connection *connection = session->connection;
        // An attached app quitting leaves the host to the others; the app a host was started for ends it.
        if (session->app)
            g_hash_table_remove(connection->sessions, session->app);
        else
            host_connection_close(connection);
    } else
        g_debug("%s: message %s is not handled", session->name, type);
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
    } else if (json_object_has_member(object, "app")) {
        const char *app = string_member(object, "app");
        handle_app_message(app ? g_hash_table_lookup(connection->sessions, app) : NULL, object_member(object, "message"));
    } else if (connection->own)
        handle_app_message(connection->own, object);
}

// ============================================================================
// Connections
// ============================================================================

static Connection *connection_new(HostServer *server, GIOStream *stream, GInputStream *input, GOutputStream *output) {
    Connection *connection = g_rc_box_new0(Connection);
    connection->server = server;
    connection->stream = stream ? g_object_ref(stream) : NULL;
    connection->input = g_data_input_stream_new(input);
    g_data_input_stream_set_newline_type(connection->input, G_DATA_STREAM_NEWLINE_TYPE_LF);
    connection->output = g_object_ref(output);
    connection->cancellable = g_cancellable_new();
    connection->sessions = g_hash_table_new_full(g_str_hash, g_str_equal, NULL, (GDestroyNotify)session_end_and_unref);
    if (!all_connections)
        all_connections = g_ptr_array_new();
    g_ptr_array_add(all_connections, connection);
    return connection;
}

void host_connection_close(Connection *connection) {
    if (connection->closed)
        return;
    // Dropping it from the server may release the last reference while this still runs.
    g_autoptr(Connection) held = connection_ref(connection);
    connection->closed = TRUE;
    g_ptr_array_remove(all_connections, connection);
    g_cancellable_cancel(connection->cancellable);
    g_hash_table_remove_all(connection->sessions);
    if (connection->own) {
        session_end(connection->own);
        g_clear_pointer(&connection->own, session_unref);
    }
    if (connection->stream)
        g_io_stream_close(connection->stream, NULL, NULL);
    if (connection->loop)
        g_main_loop_quit(connection->loop);
    if (connection->server)
        g_ptr_array_remove(connection->server->connections, connection);
    else
        connection_unref(connection); // the standard input and output's own reference
}

static void on_line(GObject *source, GAsyncResult *result, gpointer data) {
    g_autoptr(Connection) connection = data;
    g_autoptr(GError) error = NULL;
    gsize length = 0;
    g_autofree char *line = g_data_input_stream_read_line_finish_utf8(G_DATA_INPUT_STREAM(source), result, &length, &error);
    if (connection->closed)
        return;
    if (!line && connection->once && !error)
        return; // the request was the whole input; the answer ends the host
    if (!line) {
        // The other end hung up, or sent bytes that are not UTF-8.
        if (error && !g_error_matches(error, G_IO_ERROR, G_IO_ERROR_CANCELLED))
            g_debug("Closing a connection: %s", error->message);
        host_connection_close(connection);
        return;
    }
    if (length > 0)
        handle_line(connection, line);
    if (!connection->closed)
        read_next_line(connection);
}

static void read_next_line(Connection *connection) {
    g_data_input_stream_read_line_async(connection->input, G_PRIORITY_DEFAULT, connection->cancellable, on_line, connection_ref(connection));
}

void host_serve_stdio(GMainLoop *loop, const char *app_id, const char *app_name, gboolean once) {
    g_autoptr(GInputStream) input = g_unix_input_stream_new(STDIN_FILENO, FALSE);
    g_autoptr(GOutputStream) output = g_unix_output_stream_new(STDOUT_FILENO, FALSE);
    Connection *connection = connection_new(NULL, NULL, input, output);
    connection->loop = g_main_loop_ref(loop);
    connection->once = once;
    connection->own = session_new(connection, NULL, app_id, app_name);
    send_ready(connection->own);
    read_next_line(connection);
}

// ============================================================================
// Socket
// ============================================================================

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
    GIOStream *stream = G_IO_STREAM(socket);
    Connection *connection = connection_new(server, stream, g_io_stream_get_input_stream(stream), g_io_stream_get_output_stream(stream));
    g_ptr_array_add(server->connections, connection);
    read_next_line(connection);
    return TRUE;
}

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
        host_connection_close(g_ptr_array_index(server->connections, server->connections->len - 1));
    g_unlink(server->path);
}

void host_server_free(HostServer *server) {
    host_server_stop(server);
    g_clear_object(&server->service);
    g_ptr_array_unref(server->connections);
    g_free(server->path);
    g_free(server);
}
