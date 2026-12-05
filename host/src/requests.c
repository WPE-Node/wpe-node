// Requests an app makes of the desktop through the host, each answered with one response: running JavaScript, file
// dialogs (the desktop portal's), message boxes (a small page of the host's own, since WPE has no dialog widgets),
// opening URLs and files, the trash, notifications and the clipboard.

#include "daemon.h"

#include <unistd.h>

// A request in flight: the session it answers, which may end before the answer comes.
typedef struct {
    Session *session;
    gint64 request_id;
    char *path;          // show_item_in_folder: the item, for the fallback
    guint signal_id;     // a portal request: its Response subscription
    GDBusConnection *bus;
} Pending;

static Pending *pending_new(Session *session, gint64 request_id) {
    Pending *pending = g_new0(Pending, 1);
    pending->session = session_ref(session);
    pending->request_id = request_id;
    return pending;
}

static void pending_free(Pending *pending) {
    if (pending->signal_id)
        g_dbus_connection_signal_unsubscribe(pending->bus, pending->signal_id);
    g_clear_object(&pending->bus);
    session_unref(pending->session);
    g_free(pending->path);
    g_free(pending);
}
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Pending, pending_free)

static void answer(Pending *pending, JsonNode *result, const char *error) {
    if (pending->session->connection)
        send_response(pending->session, pending->request_id, result, error);
    else if (result)
        json_node_unref(result);
}

static JsonNode *null_node(void) { return json_node_new(JSON_NODE_NULL); }

static GDBusConnection *session_bus(GError **error) {
    if (!g_getenv("DBUS_SESSION_BUS_ADDRESS")) {
        g_autofree char *socket = g_build_filename(g_get_user_runtime_dir(), "bus", NULL);
        if (!g_file_test(socket, G_FILE_TEST_EXISTS)) {
            g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_NOT_FOUND, "There is no session bus");
            return NULL;
        }
    }
    return g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, error);
}

// ============================================================================
// Opening URLs and files, the trash
// ============================================================================

static void on_launched(GObject *source, GAsyncResult *result, gpointer data) {
    (void)source;
    g_autoptr(Pending) pending = data;
    g_autoptr(GError) error = NULL;
    if (g_app_info_launch_default_for_uri_finish(result, &error))
        answer(pending, null_node(), NULL);
    else
        answer(pending, NULL, error->message);
}

static void launch_uri(Pending *pending, const char *uri) {
    g_app_info_launch_default_for_uri_async(uri, NULL, NULL, on_launched, pending);
}

// With no file manager on the bus, the folder holding the item opens instead.
static void open_folder_of(Pending *pending) {
    g_autoptr(GFile) file = g_file_new_for_path(pending->path);
    g_autoptr(GFile) folder = g_file_get_parent(file);
    g_autofree char *uri = g_file_get_uri(folder ? folder : file);
    launch_uri(pending, uri);
}

static void on_items_shown(GObject *source, GAsyncResult *result, gpointer data) {
    Pending *pending = data;
    g_autoptr(GVariant) reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, NULL);
    if (!reply) {
        open_folder_of(pending);
        return;
    }
    answer(pending, null_node(), NULL);
    pending_free(pending);
}

static void show_item_in_folder(Pending *pending, const char *path) {
    g_autoptr(GFile) file = g_file_new_for_path(path);
    g_autofree char *uri = g_file_get_uri(file);
    pending->path = g_strdup(path);
    g_autoptr(GError) error = NULL;
    g_autoptr(GDBusConnection) bus = session_bus(&error);
    if (!bus) {
        open_folder_of(pending);
        return;
    }
    const char *uris[] = {uri, NULL};
    g_dbus_connection_call(bus, "org.freedesktop.FileManager1", "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1", "ShowItems",
                           g_variant_new("(^ass)", uris, ""), NULL, G_DBUS_CALL_FLAGS_NONE, 5000, NULL, on_items_shown, pending);
}

// ============================================================================
// Notifications
// ============================================================================

static void on_notified(GObject *source, GAsyncResult *result, gpointer data) {
    g_autoptr(Pending) pending = data;
    g_autoptr(GError) error = NULL;
    g_autoptr(GVariant) reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error);
    if (!reply) {
        answer(pending, NULL, error->message);
        return;
    }
    guint32 id = 0;
    g_variant_get(reply, "(u)", &id);
    JsonNode *node = json_node_new(JSON_NODE_VALUE);
    json_node_set_int(node, id);
    answer(pending, node, NULL);
}

static void notify(Pending *pending, JsonObject *request) {
    g_autoptr(GError) error = NULL;
    g_autoptr(GDBusConnection) bus = session_bus(&error);
    if (!bus) {
        answer(pending, NULL, error->message);
        pending_free(pending);
        return;
    }
    const char *icon = string_member(request, "icon"), *title = string_member(request, "title"), *body = string_member(request, "body");
    GVariantBuilder actions, hints;
    g_variant_builder_init(&actions, G_VARIANT_TYPE("as"));
    g_variant_builder_init(&hints, G_VARIANT_TYPE("a{sv}"));
    g_dbus_connection_call(bus, "org.freedesktop.Notifications", "/org/freedesktop/Notifications", "org.freedesktop.Notifications", "Notify",
                           g_variant_new("(susssasa{sv}i)", pending->session->name, 0, icon ? icon : "", title ? title : "", body ? body : "",
                                         &actions, &hints, -1),
                           G_VARIANT_TYPE("(u)"), G_DBUS_CALL_FLAGS_NONE, 5000, NULL, on_notified, pending);
}

// ============================================================================
// Clipboard
// ============================================================================

static JsonNode *read_clipboard(void) {
    WPEDisplay *display = wpe_display_get_default();
    WPEClipboard *clipboard = display ? wpe_display_get_clipboard(display) : NULL;
    g_autoptr(GBytes) bytes = NULL;
    if (clipboard)
        bytes = wpe_clipboard_read_bytes(clipboard, "text/plain;charset=utf-8");
    if (clipboard && !bytes)
        bytes = wpe_clipboard_read_bytes(clipboard, "text/plain");
    gsize length = 0;
    const char *data = bytes ? g_bytes_get_data(bytes, &length) : NULL;
    g_autofree char *text = data ? g_utf8_make_valid(data, (gssize)length) : g_strdup("");
    JsonNode *node = json_node_new(JSON_NODE_VALUE);
    json_node_set_string(node, text);
    return node;
}

static void write_clipboard(const char *text) {
    WPEDisplay *display = wpe_display_get_default();
    WPEClipboard *clipboard = display ? wpe_display_get_clipboard(display) : NULL;
    if (!clipboard)
        return;
    WPEClipboardContent *content = wpe_clipboard_content_new();
    wpe_clipboard_content_set_text(content, text ? text : "");
    wpe_clipboard_set_content(clipboard, content);
    wpe_clipboard_content_unref(content);
}

// ============================================================================
// File dialogs, through the desktop portal
// ============================================================================

typedef enum { CHOOSE_OPEN, CHOOSE_SAVE } Choice;

typedef struct {
    Pending *pending;
    Choice choice;
    gboolean multiple;
} Chooser;

static void chooser_free(Chooser *chooser) {
    pending_free(chooser->pending);
    g_free(chooser);
}

// The portal's answer: response 0 with the chosen URIs, or the dialog was cancelled.
static void on_chooser_response(GDBusConnection *bus, const char *sender, const char *path, const char *interface, const char *signal,
                                GVariant *parameters, gpointer data) {
    (void)bus;
    (void)sender;
    (void)path;
    (void)interface;
    (void)signal;
    Chooser *chooser = data;
    guint32 response = 2;
    g_autoptr(GVariant) results = NULL;
    g_variant_get(parameters, "(u@a{sv})", &response, &results);
    g_autofree const char **uris = NULL;
    if (response == 0)
        g_variant_lookup(results, "uris", "^a&s", &uris);

    JsonNode *result = null_node();
    if (uris && uris[0] && chooser->choice == CHOOSE_SAVE) {
        g_autofree char *file = g_filename_from_uri(uris[0], NULL, NULL);
        json_node_set_string(json_node_init(result, JSON_NODE_VALUE), file ? file : uris[0]);
    } else if (uris && uris[0]) {
        JsonArray *files = json_array_new();
        for (guint index = 0; uris[index]; index++) {
            g_autofree char *file = g_filename_from_uri(uris[index], NULL, NULL);
            json_array_add_string_element(files, file ? file : uris[index]);
        }
        json_node_take_array(json_node_init(result, JSON_NODE_ARRAY), files);
    }
    answer(chooser->pending, result, NULL);
    chooser_free(chooser);
}

static void on_chooser_called(GObject *source, GAsyncResult *result, gpointer data) {
    Chooser *chooser = data;
    g_autoptr(GError) error = NULL;
    g_autoptr(GVariant) reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error);
    if (!reply) {
        answer(chooser->pending, NULL, error->message);
        chooser_free(chooser);
    }
    // Otherwise the portal answers with a Response signal.
}

// filters: [{ name, extensions }] as the portal's a(sa(us)) of glob patterns.
static GVariant *portal_filters(JsonArray *filters) {
    GVariantBuilder builder;
    g_variant_builder_init(&builder, G_VARIANT_TYPE("a(sa(us))"));
    for (guint index = 0; filters && index < json_array_get_length(filters); index++) {
        JsonNode *node = json_array_get_element(filters, index);
        JsonObject *filter = JSON_NODE_HOLDS_OBJECT(node) ? json_node_get_object(node) : NULL;
        JsonArray *extensions = array_member(filter, "extensions");
        const char *name = string_member(filter, "name");
        if (!extensions)
            continue;
        GVariantBuilder patterns;
        g_variant_builder_init(&patterns, G_VARIANT_TYPE("a(us)"));
        for (guint each = 0; each < json_array_get_length(extensions); each++) {
            JsonNode *extension = json_array_get_element(extensions, each);
            if (!JSON_NODE_HOLDS_VALUE(extension) || json_node_get_value_type(extension) != G_TYPE_STRING)
                continue;
            const char *text = json_node_get_string(extension);
            g_autofree char *pattern = g_str_equal(text, "*") ? g_strdup("*") : g_strdup_printf("*.%s", text);
            g_variant_builder_add(&patterns, "(us)", 0, pattern);
        }
        g_variant_builder_add(&builder, "(sa(us))", name ? name : "", &patterns);
    }
    return g_variant_builder_end(&builder);
}

static void choose_files(Pending *pending, JsonObject *request, Choice choice) {
    g_autoptr(GError) error = NULL;
    g_autoptr(GDBusConnection) bus = session_bus(&error);
    if (!bus) {
        answer(pending, NULL, error->message);
        pending_free(pending);
        return;
    }
    static guint counter = 0;
    g_autofree char *token = g_strdup_printf("wpe_node_%u_%u", (guint)getpid(), ++counter);
    // The portal's request object for this call has a path made of our bus name and the token, known before calling,
    // so its Response cannot arrive before we listen.
    g_autofree char *sender = g_strdup(g_dbus_connection_get_unique_name(bus) + 1);
    g_strdelimit(sender, ".", '_');
    g_autofree char *handle = g_strdup_printf("/org/freedesktop/portal/desktop/request/%s/%s", sender, token);

    Chooser *chooser = g_new0(Chooser, 1);
    chooser->pending = pending;
    chooser->choice = choice;
    pending->bus = g_object_ref(bus);
    pending->signal_id = g_dbus_connection_signal_subscribe(bus, "org.freedesktop.portal.Desktop", "org.freedesktop.portal.Request", "Response",
                                                            handle, NULL, G_DBUS_SIGNAL_FLAGS_NONE,
                                                            on_chooser_response, chooser, NULL);

    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE("a{sv}"));
    g_variant_builder_add(&options, "{sv}", "handle_token", g_variant_new_string(token));
    g_variant_builder_add(&options, "{sv}", "modal", g_variant_new_boolean(TRUE));
    g_variant_builder_add(&options, "{sv}", "filters", portal_filters(array_member(request, "filters")));
    const char *default_path = string_member(request, "default_path");
    if (choice == CHOOSE_OPEN) {
        g_variant_builder_add(&options, "{sv}", "multiple", g_variant_new_boolean(bool_member(request, "multiple", FALSE)));
        g_variant_builder_add(&options, "{sv}", "directory", g_variant_new_boolean(bool_member(request, "directory", FALSE)));
        if (default_path)
            g_variant_builder_add(&options, "{sv}", "current_folder", g_variant_new_bytestring(default_path));
    } else if (default_path) {
        g_autofree char *folder = g_path_get_dirname(default_path);
        g_autofree char *name = g_path_get_basename(default_path);
        g_variant_builder_add(&options, "{sv}", "current_folder", g_variant_new_bytestring(folder));
        g_variant_builder_add(&options, "{sv}", "current_name", g_variant_new_string(name));
    }
    const char *title = string_member(request, "title");
    g_dbus_connection_call(bus, "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.FileChooser",
                           choice == CHOOSE_OPEN ? "OpenFile" : "SaveFile",
                           g_variant_new("(ssa{sv})", "", title ? title : choice == CHOOSE_OPEN ? "Open" : "Save", &options),
                           G_VARIANT_TYPE("(o)"), G_DBUS_CALL_FLAGS_NONE, G_MAXINT, NULL, on_chooser_called, chooser);
}

// ============================================================================
// Message boxes, as a small page in a window of their own
// ============================================================================

typedef struct {
    Pending *pending;
    WebKitWebView *view;
    WebKitUserContentManager *content;
    gint64 cancel_id;
    gboolean answered;
} MessageBox;

static WebKitNetworkSession *box_network = NULL;

static gboolean message_box_free(gpointer data) {
    MessageBox *box = data;
    g_object_unref(box->view);
    g_object_unref(box->content);
    pending_free(box->pending);
    g_free(box);
    return G_SOURCE_REMOVE;
}

static void message_box_answer(MessageBox *box, gint64 response) {
    if (box->answered)
        return;
    box->answered = TRUE;
    JsonNode *node = json_node_new(JSON_NODE_VALUE);
    json_node_set_int(node, response >= 0 ? response : box->cancel_id);
    answer(box->pending, node, NULL);
    g_signal_handlers_disconnect_by_data(box->content, box);
    g_signal_handlers_disconnect_by_data(box->view, box);
    WPEView *view = webkit_web_view_get_wpe_view(box->view);
    if (view) {
        g_signal_handlers_disconnect_by_data(view, box);
        wpe_view_set_toplevel(view, NULL);
    }
    // Not from inside the view's own signal.
    g_idle_add(message_box_free, box);
}

static void on_box_message(WebKitUserContentManager *manager, JSCValue *value, MessageBox *box) {
    (void)manager;
    message_box_answer(box, jsc_value_is_number(value) ? jsc_value_to_int32(value) : -1);
}

static void on_box_closed(WPEView *view, MessageBox *box) {
    (void)view;
    message_box_answer(box, -1);
}

static void on_box_gone(WebKitWebView *view, WebKitWebProcessTerminationReason reason, MessageBox *box) {
    (void)view;
    g_warning("The message box's page ended (reason %d)", reason);
    message_box_answer(box, -1);
}

static void message_box(Pending *pending, JsonObject *request) {
    JsonArray *labels = array_member(request, "buttons");
    guint count = labels ? json_array_get_length(labels) : 0;
    gint64 default_id = int_member(request, "default_id", 0);
    const char *title = string_member(request, "title"), *message = string_member(request, "message"), *detail = string_member(request, "detail");

    GString *buttons = g_string_new(NULL);
    for (guint index = 0; index < MAX(count, 1); index++) {
        JsonNode *label = count ? json_array_get_element(labels, index) : NULL;
        const char *text = label && JSON_NODE_HOLDS_VALUE(label) && json_node_get_value_type(label) == G_TYPE_STRING ? json_node_get_string(label) : "OK";
        g_autofree char *escaped = g_markup_escape_text(text, -1);
        g_string_append_printf(buttons, "<button data-i=\"%u\"%s>%s</button>", index, (gint64)index == default_id ? " autofocus" : "", escaped);
    }
    g_autofree char *message_html = g_markup_escape_text(message ? message : "", -1);
    g_autofree char *detail_html = g_markup_escape_text(detail ? detail : "", -1);
    g_autofree char *buttons_html = g_string_free(buttons, FALSE);
    g_autofree char *html = g_strdup_printf(
        "<!doctype html><meta charset=utf-8><meta name=color-scheme content=\"light dark\">"
        "<style>html{font:15px system-ui,sans-serif}body{margin:0;padding:20px;box-sizing:border-box;min-height:100vh;display:flex;"
        "flex-direction:column;gap:10px}h1{font-size:1.1em;margin:0}p{margin:0;opacity:.8;white-space:pre-wrap}"
        "div{margin-top:auto;display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}button{font:inherit;padding:6px 16px}</style>"
        "<h1>%s</h1><p>%s</p><div>%s</div>"
        "<script>const answer=(i)=>webkit.messageHandlers.wpe_node_box.postMessage(i);"
        "for(const b of document.querySelectorAll('button'))b.onclick=()=>answer(+b.dataset.i);"
        "addEventListener('keydown',(e)=>{if(e.key==='Escape')answer(-1)});</script>",
        message_html, detail_html, buttons_html);

    if (!box_network)
        box_network = webkit_network_session_new_ephemeral();
    MessageBox *box = g_new0(MessageBox, 1);
    box->pending = pending;
    box->cancel_id = (gint64)MAX(count, 1) - 1;
    box->content = webkit_user_content_manager_new();
    webkit_user_content_manager_register_script_message_handler(box->content, "wpe_node_box", NULL);
    g_signal_connect(box->content, "script-message-received::wpe_node_box", G_CALLBACK(on_box_message), box);
    box->view = WEBKIT_WEB_VIEW(g_object_ref_sink(g_object_new(WEBKIT_TYPE_WEB_VIEW, "network-session", box_network,
                                                               "user-content-manager", box->content, NULL)));
    g_signal_connect(box->view, "web-process-terminated", G_CALLBACK(on_box_gone), box);
    // A toplevel of its own, set after the view exists, since WPE maps a view when its toplevel is set (views are made
    // without one; see desktop_start).
    WPEView *view = webkit_web_view_get_wpe_view(box->view);
    if (view) {
        g_signal_connect(view, "closed", G_CALLBACK(on_box_closed), box);
        g_autoptr(WPEToplevel) toplevel = new_toplevel(wpe_view_get_display(view), pending->session, NULL);
        if (toplevel) {
            wpe_toplevel_resize(toplevel, 440, 200);
            wpe_toplevel_set_title(toplevel, title && *title ? title : pending->session->name);
            wpe_view_set_toplevel(view, toplevel);
        }
    }
    webkit_web_view_load_html(box->view, html, NULL);
}

// ============================================================================
// Requests
// ============================================================================

void handle_request(Session *session, JsonObject *message) {
    gint64 request_id = int_member(message, "request_id", -1);
    JsonObject *request = object_member(message, "request");
    const char *kind = string_member(request, "kind");
    if (request_id < 0 || !kind)
        return;

    if (g_str_equal(kind, "execute_javascript")) {
        gint64 window_id = int_member(request, "window_id", -1);
        const char *code = string_member(request, "code");
        Window *window = g_hash_table_lookup(session->windows, &window_id);
        if (!window || !code)
            send_response(session, request_id, NULL, "The window is gone.");
        else
            run_javascript(window, code, request_id);
        return;
    }
    if (g_str_equal(kind, "read_clipboard")) {
        send_response(session, request_id, read_clipboard(), NULL);
        return;
    }
    if (g_str_equal(kind, "write_clipboard")) {
        write_clipboard(string_member(request, "text"));
        send_response(session, request_id, null_node(), NULL);
        return;
    }
    if (g_str_equal(kind, "shell")) {
        g_autoptr(GError) error = NULL;
        JsonObject *shell_request = object_member(request, "request");
        JsonNode *result = shell_request ? module_request(session->app ? session->app : g_get_prgname(), shell_request, &error) : NULL;
        if (!shell_request)
            send_response(session, request_id, NULL, "A shell request needs a request object");
        else if (error)
            send_response(session, request_id, NULL, error->message);
        else
            send_response(session, request_id, result ? result : null_node(), NULL);
        return;
    }
    if (g_str_equal(kind, "trash_item")) {
        const char *path = string_member(request, "path");
        g_autoptr(GFile) file = g_file_new_for_path(path ? path : "");
        g_autoptr(GError) error = NULL;
        if (path && g_file_trash(file, NULL, &error))
            send_response(session, request_id, null_node(), NULL);
        else
            send_response(session, request_id, NULL, error ? error->message : "No path");
        return;
    }

    Pending *pending = pending_new(session, request_id);
    if (g_str_equal(kind, "open_external")) {
        const char *url = string_member(request, "url");
        launch_uri(pending, url ? url : "");
    } else if (g_str_equal(kind, "open_path")) {
        g_autoptr(GFile) file = g_file_new_for_path(string_member(request, "path") ? string_member(request, "path") : "");
        g_autofree char *uri = g_file_get_uri(file);
        launch_uri(pending, uri);
    } else if (g_str_equal(kind, "show_item_in_folder")) {
        const char *path = string_member(request, "path");
        show_item_in_folder(pending, path ? path : "");
    } else if (g_str_equal(kind, "notify")) {
        notify(pending, request);
    } else if (g_str_equal(kind, "open_dialog")) {
        choose_files(pending, request, CHOOSE_OPEN);
    } else if (g_str_equal(kind, "save_dialog")) {
        choose_files(pending, request, CHOOSE_SAVE);
    } else if (g_str_equal(kind, "message_box")) {
        message_box(pending, request);
    } else {
        g_autofree char *refusal = g_strdup_printf("%s is not supported by this host", kind);
        answer(pending, NULL, refusal);
        pending_free(pending);
    }
}
