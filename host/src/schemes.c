/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The app's own URL schemes, answered by its protocol.handle handlers.
//
// WebKit registers a scheme once for the whole process, on the web context every view shares, so each request is
// routed by the view it came from to that view's app, and refused when that app never registered the scheme.

#include "daemon.h"

static GHashTable *registered = NULL; // scheme names WebKit already sends here

static void refuse(WebKitURISchemeRequest *request, const char *message) {
    g_autoptr(GError) error = g_error_new_literal(G_IO_ERROR, G_IO_ERROR_NOT_FOUND, message);
    webkit_uri_scheme_request_finish_error(request, error);
}

static void on_scheme_request(WebKitURISchemeRequest *request, gpointer data) {
    (void)data;
    Window *window = window_for_view(webkit_uri_scheme_request_get_web_view(request));
    Session *session = window ? window->session : NULL;
    const char *scheme = webkit_uri_scheme_request_get_scheme(request);
    if (!session || !g_hash_table_contains(session->schemes, scheme)) {
        refuse(request, "No handler for this scheme");
        return;
    }

    gint64 request_id = session->next_scheme_request++;
    g_hash_table_insert(session->scheme_requests, int64_key(request_id), g_object_ref(request));
    const char *method = webkit_uri_scheme_request_get_http_method(request);

    JsonBuilder *builder = begin_message("scheme_request");
    json_builder_set_member_name(builder, "request_id");
    json_builder_add_int_value(builder, request_id);
    json_builder_set_member_name(builder, "url");
    json_builder_add_string_value(builder, webkit_uri_scheme_request_get_uri(request));
    json_builder_set_member_name(builder, "method");
    json_builder_add_string_value(builder, method && *method ? method : "GET");
    json_builder_set_member_name(builder, "headers");
    json_builder_begin_array(builder);
    SoupMessageHeaders *headers = webkit_uri_scheme_request_get_http_headers(request);
    if (headers) {
        SoupMessageHeadersIter iter;
        const char *name, *value;
        soup_message_headers_iter_init(&iter, headers);
        while (soup_message_headers_iter_next(&iter, &name, &value)) {
            json_builder_begin_array(builder);
            json_builder_add_string_value(builder, name);
            json_builder_add_string_value(builder, value);
            json_builder_end_array(builder);
        }
    }
    json_builder_end_array(builder);
    send_to_app(session, finish_message(builder));
}

// A scheme name as RFC 3986 allows it: a letter, then letters, digits, +, - or .
static gboolean valid_scheme(const char *scheme) {
    if (!scheme || !g_ascii_isalpha(*scheme))
        return FALSE;
    for (const char *c = scheme; *c; c++)
        if (!g_ascii_isalnum(*c) && *c != '+' && *c != '-' && *c != '.')
            return FALSE;
    return TRUE;
}

void register_scheme(Session *session, const char *scheme, gboolean secure, gboolean cors) {
    if (!valid_scheme(scheme))
        return;
    WebKitWebContext *context = webkit_web_context_get_default();
    if (!registered)
        registered = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, NULL);
    if (!g_hash_table_contains(registered, scheme)) {
        g_hash_table_add(registered, g_strdup(scheme));
        webkit_web_context_register_uri_scheme(context, scheme, on_scheme_request, NULL, NULL);
    }
    g_hash_table_add(session->schemes, g_strdup(scheme));
    WebKitSecurityManager *security = webkit_web_context_get_security_manager(context);
    if (secure)
        webkit_security_manager_register_uri_scheme_as_secure(security, scheme);
    if (cors)
        webkit_security_manager_register_uri_scheme_as_cors_enabled(security, scheme);
}

// The reply `{ ok: true, status, headers: [[name, value]], body: base64 }` or `{ ok: false, error }`.
void answer_scheme_request(Session *session, gint64 request_id, JsonObject *reply) {
    WebKitURISchemeRequest *request = g_hash_table_lookup(session->scheme_requests, &request_id);
    if (!request)
        return;
    g_autoptr(WebKitURISchemeRequest) held = g_object_ref(request);
    g_hash_table_remove(session->scheme_requests, &request_id);

    if (!bool_member(reply, "ok", FALSE)) {
        const char *error = string_member(reply, "error");
        g_autoptr(GError) failure = g_error_new_literal(G_IO_ERROR, G_IO_ERROR_FAILED, error ? error : "The app gave no response");
        webkit_uri_scheme_request_finish_error(request, failure);
        return;
    }

    const char *body = string_member(reply, "body");
    gsize length = 0;
    guchar *data = g_base64_decode(body ? body : "", &length);
    g_autoptr(GBytes) bytes = g_bytes_new_take(data, length);
    g_autoptr(GInputStream) stream = g_memory_input_stream_new_from_bytes(bytes);
    g_autoptr(WebKitURISchemeResponse) response = webkit_uri_scheme_response_new(stream, (gint64)length);
    webkit_uri_scheme_response_set_status(response, (guint)int_member(reply, "status", 200), NULL);

    SoupMessageHeaders *headers = soup_message_headers_new(SOUP_MESSAGE_HEADERS_RESPONSE);
    JsonArray *pairs = array_member(reply, "headers");
    for (guint index = 0; pairs && index < json_array_get_length(pairs); index++) {
        JsonNode *pair = json_array_get_element(pairs, index);
        JsonArray *fields = JSON_NODE_HOLDS_ARRAY(pair) ? json_node_get_array(pair) : NULL;
        if (!fields || json_array_get_length(fields) != 2)
            continue;
        JsonNode *name_node = json_array_get_element(fields, 0), *value_node = json_array_get_element(fields, 1);
        if (!JSON_NODE_HOLDS_VALUE(name_node) || !JSON_NODE_HOLDS_VALUE(value_node) || json_node_get_value_type(name_node) != G_TYPE_STRING || json_node_get_value_type(value_node) != G_TYPE_STRING)
            continue;
        const char *name = json_node_get_string(name_node);
        const char *value = json_node_get_string(value_node);
        if (g_ascii_strcasecmp(name, "content-type") == 0)
            webkit_uri_scheme_response_set_content_type(response, value);
        soup_message_headers_append(headers, name, value);
    }
    webkit_uri_scheme_response_set_http_headers(response, headers);
    webkit_uri_scheme_request_finish_with_response(request, response);
}

void session_drop_scheme_requests(Session *session) {
    GHashTableIter iter;
    gpointer value;
    g_hash_table_iter_init(&iter, session->scheme_requests);
    while (g_hash_table_iter_next(&iter, NULL, &value))
        refuse(value, "The app has ended.");
    g_hash_table_remove_all(session->scheme_requests);
}
