/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Building, sending and reading protocol messages with json-glib.

#include "daemon.h"

JsonBuilder *begin_message(const char *type) {
    JsonBuilder *builder = json_builder_new();
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "type");
    json_builder_add_string_value(builder, type);
    return builder;
}

JsonNode *finish_message(JsonBuilder *builder) {
    g_autoptr(JsonBuilder) owned = builder;
    json_builder_end_object(owned);
    return json_builder_get_root(owned);
}

JsonBuilder *begin_window_event(Window *window, const char *kind) {
    JsonBuilder *builder = begin_message("window_event");
    json_builder_set_member_name(builder, "window_id");
    json_builder_add_int_value(builder, window->id);
    json_builder_set_member_name(builder, "event");
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "kind");
    json_builder_add_string_value(builder, kind);
    return builder;
}

void send_window_event(Window *window, JsonBuilder *builder) {
    json_builder_end_object(builder); // the event
    JsonNode *message = finish_message(builder);
    if (window->session)
        send_to_app(window->session, message);
    else
        json_node_unref(message);
}

void send_simple_event(Window *window, const char *kind, const char *member, const char *value) {
    JsonBuilder *builder = begin_window_event(window, kind);
    if (member) {
        json_builder_set_member_name(builder, member);
        json_builder_add_string_value(builder, value ? value : "");
    }
    send_window_event(window, builder);
}

void connection_write(Connection *connection, JsonNode *root) {
    if (connection->closed)
        return;
    g_autoptr(JsonGenerator) generator = json_generator_new();
    json_generator_set_root(generator, root);
    gsize length = 0;
    g_autofree char *text = json_generator_to_data(generator, &length);
    g_autofree char *line = g_strconcat(text, "\n", NULL);

    g_autoptr(GError) error = NULL;
    if (!g_output_stream_write_all(connection->output, line, length + 1, NULL, connection->cancellable, &error) ||
        !g_output_stream_flush(connection->output, connection->cancellable, &error)) {
        g_debug("Closing a connection that cannot be written to: %s", error->message);
        host_connection_close(connection);
    }
}

// An app attached to a shared host hears `{ "app": app, "message": message }`; the app a host was started for hears
// the message alone.
void send_to_app(Session *session, JsonNode *message) {
    g_autoptr(JsonNode) owned = message;
    Connection *connection = session->connection;
    if (!connection)
        return;
    if (!session->app) {
        connection_write(connection, owned);
        return;
    }
    g_autoptr(JsonBuilder) builder = json_builder_new();
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "app");
    json_builder_add_string_value(builder, session->app);
    json_builder_set_member_name(builder, "message");
    json_builder_add_value(builder, g_steal_pointer(&owned));
    json_builder_end_object(builder);
    g_autoptr(JsonNode) root = json_builder_get_root(builder);
    connection_write(connection, root);
}

void send_response(Session *session, gint64 request_id, JsonNode *result, const char *error) {
    JsonBuilder *builder = begin_message("response");
    json_builder_set_member_name(builder, "request_id");
    json_builder_add_int_value(builder, request_id);
    json_builder_set_member_name(builder, "ok");
    json_builder_add_boolean_value(builder, error == NULL);
    if (error) {
        json_builder_set_member_name(builder, "error");
        json_builder_add_string_value(builder, error);
        if (result)
            json_node_unref(result);
    } else if (result) {
        json_builder_set_member_name(builder, "result");
        json_builder_add_value(builder, result);
    }
    send_to_app(session, finish_message(builder));
    if (session->connection && session->connection->once)
        host_connection_close(session->connection);
}

// ============================================================================
// Reading members
// ============================================================================

const char *string_member(JsonObject *object, const char *name) {
    JsonNode *node = object ? json_object_get_member(object, name) : NULL;
    return node && JSON_NODE_HOLDS_VALUE(node) && json_node_get_value_type(node) == G_TYPE_STRING ? json_node_get_string(node) : NULL;
}

gint64 int_member(JsonObject *object, const char *name, gint64 fallback) {
    JsonNode *node = object ? json_object_get_member(object, name) : NULL;
    if (!node || !JSON_NODE_HOLDS_VALUE(node))
        return fallback;
    GType type = json_node_get_value_type(node);
    if (type == G_TYPE_INT64)
        return json_node_get_int(node);
    if (type == G_TYPE_DOUBLE)
        return (gint64)json_node_get_double(node);
    return fallback;
}

gboolean bool_member(JsonObject *object, const char *name, gboolean fallback) {
    JsonNode *node = object ? json_object_get_member(object, name) : NULL;
    return node && JSON_NODE_HOLDS_VALUE(node) && json_node_get_value_type(node) == G_TYPE_BOOLEAN ? json_node_get_boolean(node) : fallback;
}

JsonObject *object_member(JsonObject *object, const char *name) {
    JsonNode *node = object ? json_object_get_member(object, name) : NULL;
    return node && JSON_NODE_HOLDS_OBJECT(node) ? json_node_get_object(node) : NULL;
}

JsonArray *array_member(JsonObject *object, const char *name) {
    JsonNode *node = object ? json_object_get_member(object, name) : NULL;
    return node && JSON_NODE_HOLDS_ARRAY(node) ? json_node_get_array(node) : NULL;
}

GHashTable *int64_table_new(GDestroyNotify value_free) {
    return g_hash_table_new_full(g_int64_hash, g_int64_equal, g_free, value_free);
}

gint64 *int64_key(gint64 value) {
    gint64 *key = g_new(gint64, 1);
    *key = value;
    return key;
}
