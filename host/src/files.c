/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Files a page picks and saves. A page's file input asks the app, which shows its file dialog as Electron does; the
// app answers with the paths chosen. A download is put to the app (Electron's will-download), which gives it a place
// or cancels it, and hears how it goes until it is done.

#include "daemon.h"

// ============================================================================
// File inputs
// ============================================================================

// Every chooser waits in the session for the app's choose_files; WebKit cancels one dropped unanswered.
gboolean files_run_chooser(WebKitWebView *view, WebKitFileChooserRequest *request, Window *window) {
    (void)view;
    Session *session = window->session;
    if (!session)
        return FALSE;
    gint64 chooser_id = session->next_chooser_id++;
    g_hash_table_insert(session->choosers, int64_key(chooser_id), g_object_ref(request));

    JsonBuilder *builder = begin_window_event(window, "file_chooser");
    json_builder_set_member_name(builder, "chooser_id");
    json_builder_add_int_value(builder, chooser_id);
    json_builder_set_member_name(builder, "multiple");
    json_builder_add_boolean_value(builder, webkit_file_chooser_request_get_select_multiple(request));
    json_builder_set_member_name(builder, "mime_types");
    json_builder_begin_array(builder);
    const char *const *types = webkit_file_chooser_request_get_mime_types(request);
    for (guint index = 0; types && types[index]; index++)
        json_builder_add_string_value(builder, types[index]);
    json_builder_end_array(builder);
    send_window_event(window, builder);
    return TRUE;
}

void files_choose(Session *session, gint64 chooser_id, JsonArray *paths) {
    WebKitFileChooserRequest *request = g_hash_table_lookup(session->choosers, &chooser_id);
    if (!request)
        return;
    g_autoptr(GPtrArray) files = g_ptr_array_new();
    for (guint index = 0; paths && index < json_array_get_length(paths); index++) {
        JsonNode *node = json_array_get_element(paths, index);
        if (JSON_NODE_HOLDS_VALUE(node) && json_node_get_value_type(node) == G_TYPE_STRING)
            g_ptr_array_add(files, (gpointer)json_node_get_string(node));
    }
    if (files->len > 0) {
        g_ptr_array_add(files, NULL);
        webkit_file_chooser_request_select_files(request, (const char *const *)files->pdata);
    } else
        webkit_file_chooser_request_cancel(request);
    g_hash_table_remove(session->choosers, &chooser_id);
}

// ============================================================================
// Downloads
// ============================================================================

// At most this often a download's progress goes to the app, which Electron's updated event needs no more of.
#define PROGRESS_INTERVAL_US (250 * G_TIME_SPAN_MILLISECOND)

typedef struct {
    Session *session; // borrowed: the session's table owns the download
    gint64 id;
    WebKitDownload *download;
    gint64 last_progress;
    gboolean finished;
    gboolean failed;
    gboolean cancelled;
    char *error;
} Download;

// Dropped from its session: done, or the app gone, which cancels one still running.
void download_free(gpointer data) {
    Download *download = data;
    g_signal_handlers_disconnect_by_data(download->download, download);
    if (!download->finished)
        webkit_download_cancel(download->download);
    g_object_unref(download->download);
    g_free(download->error);
    g_free(download);
}

static void add_size(JsonBuilder *builder, const char *name, guint64 size) {
    json_builder_set_member_name(builder, name);
    json_builder_add_int_value(builder, (gint64)MIN(size, (guint64)G_MAXINT64));
}

static guint64 total_bytes(WebKitDownload *download) {
    WebKitURIResponse *response = webkit_download_get_response(download);
    return response ? webkit_uri_response_get_content_length(response) : 0;
}

// Known once the response arrives: what it is and how big. Handled later, by the app's set_destination or cancel.
static gboolean on_decide_destination(WebKitDownload *webkit_download, const char *suggested, Download *download) {
    WebKitURIResponse *response = webkit_download_get_response(webkit_download);
    WebKitURIRequest *request = webkit_download_get_request(webkit_download);
    WebKitWebView *view = webkit_download_get_web_view(webkit_download);
    Window *window = view ? window_for_view(view) : NULL;
    const char *url = response ? webkit_uri_response_get_uri(response) : NULL;
    if (!url && request)
        url = webkit_uri_request_get_uri(request);

    JsonBuilder *builder = begin_message("download_started");
    json_builder_set_member_name(builder, "download_id");
    json_builder_add_int_value(builder, download->id);
    json_builder_set_member_name(builder, "window_id");
    if (window && window->session == download->session)
        json_builder_add_int_value(builder, window->id);
    else
        json_builder_add_null_value(builder);
    json_builder_set_member_name(builder, "url");
    json_builder_add_string_value(builder, url ? url : "");
    json_builder_set_member_name(builder, "suggested_filename");
    json_builder_add_string_value(builder, suggested ? suggested : "");
    json_builder_set_member_name(builder, "mime_type");
    const char *type = response ? webkit_uri_response_get_mime_type(response) : NULL;
    json_builder_add_string_value(builder, type ? type : "");
    add_size(builder, "total_bytes", total_bytes(webkit_download));
    send_to_app(download->session, finish_message(builder));
    return TRUE;
}

static void on_received_data(WebKitDownload *webkit_download, guint64 length, Download *download) {
    (void)length;
    gint64 now = g_get_monotonic_time();
    if (now - download->last_progress < PROGRESS_INTERVAL_US)
        return;
    download->last_progress = now;
    JsonBuilder *builder = begin_message("download_progress");
    json_builder_set_member_name(builder, "download_id");
    json_builder_add_int_value(builder, download->id);
    add_size(builder, "received_bytes", webkit_download_get_received_data_length(webkit_download));
    add_size(builder, "total_bytes", total_bytes(webkit_download));
    send_to_app(download->session, finish_message(builder));
}

// WebKit reports a failure, then finished as for any download.
static void on_failed(WebKitDownload *webkit_download, GError *error, Download *download) {
    (void)webkit_download;
    download->failed = TRUE;
    if (g_error_matches(error, WEBKIT_DOWNLOAD_ERROR, WEBKIT_DOWNLOAD_ERROR_CANCELLED_BY_USER))
        download->cancelled = TRUE;
    g_free(download->error);
    download->error = g_strdup(error->message);
}

static void on_finished(WebKitDownload *webkit_download, Download *download) {
    download->finished = TRUE;
    JsonBuilder *builder = begin_message("download_done");
    json_builder_set_member_name(builder, "download_id");
    json_builder_add_int_value(builder, download->id);
    json_builder_set_member_name(builder, "state");
    json_builder_add_string_value(builder, download->cancelled ? "cancelled" : download->failed ? "interrupted" : "completed");
    add_size(builder, "received_bytes", webkit_download_get_received_data_length(webkit_download));
    if (download->error && !download->cancelled) {
        json_builder_set_member_name(builder, "error");
        json_builder_add_string_value(builder, download->error);
    }
    send_to_app(download->session, finish_message(builder));
    gint64 id = download->id;
    g_hash_table_remove(download->session->downloads, &id);
}

void files_download_started(WebKitNetworkSession *network, WebKitDownload *webkit_download, Session *session) {
    (void)network;
    if (!session->connection) {
        webkit_download_cancel(webkit_download);
        return;
    }
    Download *download = g_new0(Download, 1);
    download->session = session;
    download->id = session->next_download_id++;
    download->download = g_object_ref(webkit_download);
    g_hash_table_insert(session->downloads, int64_key(download->id), download);
    g_signal_connect(webkit_download, "decide-destination", G_CALLBACK(on_decide_destination), download);
    g_signal_connect(webkit_download, "received-data", G_CALLBACK(on_received_data), download);
    g_signal_connect(webkit_download, "failed", G_CALLBACK(on_failed), download);
    g_signal_connect(webkit_download, "finished", G_CALLBACK(on_finished), download);
}

// The app's word on a download: where to put it (an absolute path; an existing file there is replaced, as the app's
// save dialog already asked), or to cancel it.
void files_download_command(Session *session, gint64 download_id, JsonObject *command) {
    Download *download = g_hash_table_lookup(session->downloads, &download_id);
    const char *kind = string_member(command, "kind");
    if (!download || !kind)
        return;
    if (g_str_equal(kind, "set_destination")) {
        const char *path = string_member(command, "path");
        if (!path || !g_path_is_absolute(path)) {
            webkit_download_cancel(download->download);
            return;
        }
        g_autofree char *folder = g_path_get_dirname(path);
        g_mkdir_with_parents(folder, 0755);
        webkit_download_set_allow_overwrite(download->download, TRUE);
        webkit_download_set_destination(download->download, path);
    } else if (g_str_equal(kind, "cancel"))
        webkit_download_cancel(download->download);
}
