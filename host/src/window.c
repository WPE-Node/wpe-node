// Windows: a WebKit view in a WPE toplevel, its events, the app's commands, the page's ipcRenderer calls, navigation
// decisions and running JavaScript in the page.
//
// A hidden window has no toplevel: hiding drops it and showing makes a fresh one. That is also how a window whose close
// was refused gets a close button that works again, since WPE asks a toplevel to close only once.

#include "daemon.h"

#include <string.h>

#ifdef HAVE_WPE_WAYLAND
#include <wpe/wayland/wpe-wayland.h>
#endif

#define WINDOW_KEY "wpe-node-window"

static void window_clear(Window *window) {
    g_clear_pointer(&window->input_region, g_array_unref);
    g_clear_object(&window->view);
    g_clear_object(&window->content);
    g_free(window->title);
}

Window *window_ref(Window *window) { return g_rc_box_acquire(window); }
void window_unref(Window *window) { g_rc_box_release_full(window, (GDestroyNotify)window_clear); }

Window *window_for_view(WebKitWebView *view) { return view ? g_object_get_data(G_OBJECT(view), WINDOW_KEY) : NULL; }

static WPEView *wpe_view_of(Window *window) { return webkit_web_view_get_wpe_view(window->view); }

static WPEToplevel *toplevel_of(Window *window) {
    WPEView *view = wpe_view_of(window);
    return view ? wpe_view_get_toplevel(view) : NULL;
}

// ============================================================================
// Events
// ============================================================================

void report_state(Window *window) {
    WPEToplevel *toplevel = toplevel_of(window);
    if (toplevel) {
        WPEToplevelState state = wpe_toplevel_get_state(toplevel);
        window->maximized = (state & WPE_TOPLEVEL_STATE_MAXIMIZED) != 0;
        window->fullscreen = (state & WPE_TOPLEVEL_STATE_FULLSCREEN) != 0;
    }
    JsonBuilder *builder = begin_window_event(window, "state");
    json_builder_set_member_name(builder, "maximized");
    json_builder_add_boolean_value(builder, window->maximized);
    json_builder_set_member_name(builder, "minimized");
    json_builder_add_boolean_value(builder, window->minimized);
    json_builder_set_member_name(builder, "fullscreen");
    json_builder_add_boolean_value(builder, window->fullscreen);
    json_builder_set_member_name(builder, "visible");
    json_builder_add_boolean_value(builder, window->visible);
    send_window_event(window, builder);
}

static void ready_to_show(Window *window) {
    if (window->shown_ready)
        return;
    window->shown_ready = TRUE;
    send_simple_event(window, "ready_to_show", NULL, NULL);
}

static void on_load_changed(WebKitWebView *view, WebKitLoadEvent event, Window *window) {
    g_autoptr(Window) held = window_ref(window);
    if (event == WEBKIT_LOAD_COMMITTED)
        send_simple_event(window, "url", "url", webkit_web_view_get_uri(view));
    if (event != WEBKIT_LOAD_FINISHED)
        return;
    send_simple_event(window, "did_finish_load", "url", webkit_web_view_get_uri(view));
    ready_to_show(window);
}

static gboolean on_load_failed(WebKitWebView *view, WebKitLoadEvent event, const char *uri, GError *error, Window *window) {
    (void)view;
    (void)event;
    g_autoptr(Window) held = window_ref(window);
    JsonBuilder *builder = begin_window_event(window, "did_fail_load");
    json_builder_set_member_name(builder, "url");
    json_builder_add_string_value(builder, uri ? uri : "");
    json_builder_set_member_name(builder, "error");
    json_builder_add_string_value(builder, error ? error->message : "");
    send_window_event(window, builder);
    ready_to_show(window);
    return FALSE;
}

static void on_title(WebKitWebView *view, GParamSpec *spec, Window *window) {
    (void)spec;
    send_simple_event(window, "title", "title", webkit_web_view_get_title(view));
}

static void on_web_process_terminated(WebKitWebView *view, WebKitWebProcessTerminationReason reason, Window *window) {
    (void)view;
    send_simple_event(window, "render_process_gone", "reason",
                      reason == WEBKIT_WEB_PROCESS_CRASHED ? "crashed" : reason == WEBKIT_WEB_PROCESS_EXCEEDED_MEMORY_LIMIT ? "oom" : "killed");
}

// The desktop's close button, or the page's window.close(): the app decides, as Electron's close event lets it.
static void request_close(Window *window) { send_simple_event(window, "close_requested", NULL, NULL); }

static void on_page_close(WebKitWebView *view, Window *window) {
    (void)view;
    request_close(window);
}

static void on_toplevel_closed(WPEView *view, Window *window) {
    (void)view;
    window->toplevel_closed = TRUE;
    request_close(window);
}

static void on_resized(WPEView *view, Window *window) {
    int width = wpe_view_get_width(view), height = wpe_view_get_height(view);
    if (width <= 0 || height <= 0)
        return;
    window->width = width;
    window->height = height;
    // Wayland tells a window nothing of where it is.
    JsonBuilder *builder = begin_window_event(window, "bounds");
    json_builder_set_member_name(builder, "bounds");
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "x");
    json_builder_add_int_value(builder, 0);
    json_builder_set_member_name(builder, "y");
    json_builder_add_int_value(builder, 0);
    json_builder_set_member_name(builder, "width");
    json_builder_add_int_value(builder, width);
    json_builder_set_member_name(builder, "height");
    json_builder_add_int_value(builder, height);
    json_builder_end_object(builder);
    send_window_event(window, builder);
}

static void on_toplevel_state_changed(WPEView *view, WPEToplevelState previous, Window *window) {
    (void)view;
    (void)previous;
    report_state(window);
}

static void on_focus(WPEView *view, GParamSpec *spec, Window *window) {
    (void)spec;
    gboolean focused = wpe_view_get_has_focus(view);
    if (focused && window->session)
        follow_focus(window->session);
    JsonBuilder *builder = begin_window_event(window, "focus");
    json_builder_set_member_name(builder, "focused");
    json_builder_add_boolean_value(builder, focused);
    send_window_event(window, builder);
}

// ============================================================================
// Toplevels
// ============================================================================

WPEToplevel *new_toplevel(WPEDisplay *display, Session *session, Window *window) {
#ifdef HAVE_WPE_TOPLEVEL_ROLES
    if (WPE_IS_DISPLAY_WAYLAND(display)) {
        // An app run on its own is the program the host is named after; an app in the daemon has its id.
        const char *app_id = session && session->app ? session->app : g_get_prgname();
        int layer = window ? window->layer : -1;
        WPEToplevel *toplevel = WPE_TOPLEVEL(g_object_new(WPE_TYPE_TOPLEVEL_WAYLAND, "display", display, "max-views", 1, "app-id", app_id, "layer", layer, NULL));
        if (layer >= 0) {
            WPEToplevelWayland *shell = WPE_TOPLEVEL_WAYLAND(toplevel);
            // Sized first, so the layer state it sends asks for the window's size rather than WPE's default one.
            wpe_toplevel_resize(toplevel, window->width, window->height);
            wpe_toplevel_wayland_set_layer_anchor(shell, window->layer_anchor);
            wpe_toplevel_wayland_set_layer_exclusive_zone(shell, window->layer_exclusive_zone);
            wpe_toplevel_wayland_set_layer_keyboard_interactivity(shell, window->layer_keyboard);
            wpe_toplevel_wayland_set_layer_margin(shell, window->layer_margin[0], window->layer_margin[1], window->layer_margin[2], window->layer_margin[3]);
        }
        return toplevel;
    }
#else
    (void)session;
    if (window && window->layer >= 0)
        g_warning("This WPE has no layer surfaces; the shell window is an ordinary window");
#endif
    return wpe_display_create_toplevel(display, 1);
}

// Where the window takes the pointer, set on its Wayland surface; other displays have no such thing.
static void apply_input_region(Window *window) {
#ifdef HAVE_WPE_WAYLAND
    WPEToplevel *toplevel = toplevel_of(window);
    if (!toplevel || !WPE_IS_TOPLEVEL_WAYLAND(toplevel))
        return;
    struct wl_surface *surface = wpe_toplevel_wayland_get_wl_surface(WPE_TOPLEVEL_WAYLAND(toplevel));
    WPEDisplay *display = wpe_toplevel_get_display(toplevel);
    if (!surface || !display)
        return;
    if (!window->input_region) {
        wl_surface_set_input_region(surface, NULL);
    } else {
        struct wl_region *region = wl_compositor_create_region(wpe_display_wayland_get_wl_compositor(WPE_DISPLAY_WAYLAND(display)));
        for (guint index = 0; index < window->input_region->len; index++) {
            WPERectangle *rect = &g_array_index(window->input_region, WPERectangle, index);
            wl_region_add(region, rect->x, rect->y, rect->width, rect->height);
        }
        wl_surface_set_input_region(surface, region);
        wl_region_destroy(region);
    }
    // The region takes effect on the surface's next commit, which an idle page may not make.
    wl_surface_commit(surface);
#else
    (void)window;
#endif
}

// Gives a hidden window a fresh toplevel with its title, size and state.
static void attach_toplevel(Window *window) {
    WPEView *view = wpe_view_of(window);
    if (!view)
        return;
    g_autoptr(WPEToplevel) toplevel = new_toplevel(wpe_view_get_display(view), window->session, window);
    if (!toplevel)
        return;
    window->toplevel_closed = FALSE;
    window->minimized = FALSE;
    // Sized and titled before the view joins it: joining resizes the view to the toplevel, which the view's resize
    // handler would then keep as the window's size.
    wpe_toplevel_resize(toplevel, window->width, window->height);
    if (window->title)
        wpe_toplevel_set_title(toplevel, window->title);
    wpe_view_set_toplevel(view, toplevel);
    window->toplevel_layer = window->layer;
    apply_input_region(window);
    if (window->fullscreen)
        wpe_toplevel_fullscreen(toplevel);
    else if (window->maximized)
        wpe_toplevel_maximize(toplevel);
    wpe_view_set_visible(view, TRUE);
}

// Hides a window by dropping its toplevel; the page keeps its size, so it lays out as it will be shown.
static void detach_toplevel(Window *window) {
    WPEView *view = wpe_view_of(window);
    if (!view)
        return;
    int width = window->width, height = window->height;
    // A new view has no toplevel yet (see desktop_start), and is given its size here all the same.
    if (wpe_view_get_toplevel(view))
        wpe_view_set_toplevel(view, NULL);
    if (width > 0 && height > 0)
        wpe_view_resized(view, width, height);
}

static void show_window(Window *window) {
    // Visible first, so the state the new toplevel reports as it maps says so.
    window->visible = TRUE;
    if (!toplevel_of(window) || window->toplevel_closed || window->minimized) {
        detach_toplevel(window);
        attach_toplevel(window);
    }
    report_state(window);
}

static void hide_window(Window *window) {
    detach_toplevel(window);
    window->visible = FALSE;
    report_state(window);
}

// ============================================================================
// Creating and closing
// ============================================================================

static gboolean on_page_message(WebKitUserContentManager *manager, JSCValue *value, WebKitScriptMessageReply *reply, Window *window);

// `{ layer, anchor: [edges], exclusive_zone, keyboard, margin: [top, right, bottom, left] }`, or none.
static void read_layer(Window *window, JsonObject *settings) {
    window->layer = -1;
    window->layer_anchor = 0;
    window->layer_exclusive_zone = 0;
    window->layer_keyboard = 0;
    memset(window->layer_margin, 0, sizeof(window->layer_margin));
    const char *layer = string_member(settings, "layer");
    static const char *const layers[] = {"background", "bottom", "top", "overlay"};
    for (int index = 0; layer && index < 4; index++)
        if (g_str_equal(layer, layers[index]))
            window->layer = index;
    if (window->layer < 0)
        return;

    JsonArray *anchor = array_member(settings, "anchor");
    static const char *const edges[] = {"top", "bottom", "left", "right"};
    for (guint index = 0; anchor && index < json_array_get_length(anchor); index++) {
        JsonNode *edge = json_array_get_element(anchor, index);
        if (!JSON_NODE_HOLDS_VALUE(edge) || json_node_get_value_type(edge) != G_TYPE_STRING)
            continue;
        for (int bit = 0; bit < 4; bit++)
            if (g_str_equal(json_node_get_string(edge), edges[bit]))
                window->layer_anchor |= 1u << bit;
    }
    window->layer_exclusive_zone = (int)CLAMP(int_member(settings, "exclusive_zone", 0), -1, 16384);
    const char *keyboard = string_member(settings, "keyboard");
    window->layer_keyboard = g_strcmp0(keyboard, "exclusive") == 0 ? 1 : g_strcmp0(keyboard, "on_demand") == 0 ? 2 : 0;
    JsonArray *margin = array_member(settings, "margin");
    for (guint index = 0; margin && index < 4 && index < json_array_get_length(margin); index++) {
        JsonNode *value = json_array_get_element(margin, index);
        if (JSON_NODE_HOLDS_VALUE(value) && json_node_get_value_type(value) != G_TYPE_STRING)
            window->layer_margin[index] = (int)CLAMP(json_node_get_int(value), -16384, 16384);
    }
}
static gboolean on_decide_policy(WebKitWebView *view, WebKitPolicyDecision *decision, WebKitPolicyDecisionType type, Window *window);
static WebKitWebView *on_create(WebKitWebView *view, WebKitNavigationAction *action, Window *window);

void create_window(Session *session, JsonObject *message) {
    gint64 id = int_member(message, "window_id", -1);
    JsonObject *settings = object_member(message, "settings");
    if (id < 0 || g_hash_table_contains(session->windows, &id)) {
        g_warning("%s: create_window without a new window id", session->name);
        return;
    }

    Window *window = g_rc_box_new0(Window);
    window->session = session;
    window->id = id;
    window->title = g_strdup(string_member(settings, "title"));
    window->width = (int)CLAMP(int_member(settings, "width", 800), 1, 16384);
    window->height = (int)CLAMP(int_member(settings, "height", 600), 1, 16384);
    window->fullscreen = bool_member(settings, "fullscreen", FALSE);
    window->toplevel_layer = -1;
    read_layer(window, object_member(settings, "layer"));

    // The page's way to the app: window.webkit.messageHandlers.wpe_node, with a reply for ipcRenderer.invoke.
    window->content = webkit_user_content_manager_new();
    webkit_user_content_manager_register_script_message_handler_with_reply(window->content, "wpe_node", NULL);
    const char *preload = string_member(settings, "preload_source");
    if (preload && *preload) {
        g_autoptr(WebKitUserScript) script = webkit_user_script_new(preload, WEBKIT_USER_CONTENT_INJECT_TOP_FRAME,
                                                                    WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL);
        webkit_user_content_manager_add_script(window->content, script);
    }

    window->view = WEBKIT_WEB_VIEW(g_object_ref_sink(g_object_new(WEBKIT_TYPE_WEB_VIEW, "network-session", session->network,
                                                                  "user-content-manager", window->content, NULL)));
    g_object_set_data(G_OBJECT(window->view), WINDOW_KEY, window);

    WebKitSettings *web_settings = webkit_web_view_get_settings(window->view);
    webkit_settings_set_allow_file_access_from_file_urls(web_settings, TRUE);
    webkit_settings_set_allow_universal_access_from_file_urls(web_settings, TRUE);
    webkit_settings_set_enable_developer_extras(web_settings, bool_member(settings, "developer_tools", FALSE));
    webkit_settings_set_javascript_can_access_clipboard(web_settings, TRUE);
    // As in Electron, a page may call window.open without a click; the app's window open handler decides.
    webkit_settings_set_javascript_can_open_windows_automatically(web_settings, TRUE);
    if (g_strcmp0(g_getenv("WPE_NODE_CONSOLE"), "1") == 0)
        webkit_settings_set_enable_write_console_messages_to_stdout(web_settings, TRUE);

    WebKitColor background;
    const char *color = string_member(settings, "background");
    if (color && webkit_color_parse(&background, color))
        webkit_web_view_set_background_color(window->view, &background);

    g_signal_connect(window->content, "script-message-with-reply-received::wpe_node", G_CALLBACK(on_page_message), window);
    g_signal_connect(window->view, "load-changed", G_CALLBACK(on_load_changed), window);
    g_signal_connect(window->view, "load-failed", G_CALLBACK(on_load_failed), window);
    g_signal_connect(window->view, "notify::title", G_CALLBACK(on_title), window);
    g_signal_connect(window->view, "web-process-terminated", G_CALLBACK(on_web_process_terminated), window);
    g_signal_connect(window->view, "close", G_CALLBACK(on_page_close), window);
    g_signal_connect(window->view, "decide-policy", G_CALLBACK(on_decide_policy), window);
    g_signal_connect(window->view, "create", G_CALLBACK(on_create), window);
    WPEView *view = wpe_view_of(window);
    if (view) {
        g_signal_connect(view, "closed", G_CALLBACK(on_toplevel_closed), window);
        g_signal_connect(view, "resized", G_CALLBACK(on_resized), window);
        g_signal_connect(view, "toplevel-state-changed", G_CALLBACK(on_toplevel_state_changed), window);
        g_signal_connect(view, "notify::has-focus", G_CALLBACK(on_focus), window);
    }

    g_hash_table_insert(session->windows, &window->id, window);
    // A window starts hidden, as Electron's show: false, and the app shows it; the page still lays out at its size.
    detach_toplevel(window);
}

void window_close(Window *window, gboolean announce) {
    if (!window->session)
        return;
    g_autoptr(Window) held = window_ref(window);
    if (announce)
        send_simple_event(window, "closed", NULL, NULL);
    // A failed send closes the connection, which ends this window's session and the window with it.
    if (!window->session)
        return;
    WPEView *view = wpe_view_of(window);
    if (view) {
        g_signal_handlers_disconnect_by_data(view, window);
        wpe_view_set_toplevel(view, NULL);
    }
    g_signal_handlers_disconnect_by_data(window->view, window);
    g_signal_handlers_disconnect_by_data(window->content, window);
    g_object_set_data(G_OBJECT(window->view), WINDOW_KEY, NULL);
    Session *session = window->session;
    window->session = NULL;
    g_hash_table_remove(session->windows, &window->id);
}

// ============================================================================
// The page's ipcRenderer
// ============================================================================

typedef struct {
    WebKitScriptMessageReply *reply;
    JSCContext *context;
} PageCall;

void page_call_free(gpointer data) {
    PageCall *call = data;
    webkit_script_message_reply_unref(call->reply);
    g_object_unref(call->context);
    g_free(call);
}

// The preload's ipcRenderer posts `{ "kind": "invoke" | "send", "channel", "payload" }` as a JSON string.
static gboolean on_page_message(WebKitUserContentManager *manager, JSCValue *value, WebKitScriptMessageReply *reply, Window *window) {
    (void)manager;
    Session *session = window->session;
    if (!session)
        return FALSE;
    g_autofree char *text = jsc_value_to_string(value);
    g_autoptr(JsonParser) parser = json_parser_new();
    JsonNode *root = text && json_parser_load_from_data(parser, text, -1, NULL) ? json_parser_get_root(parser) : NULL;
    JsonObject *message = root && JSON_NODE_HOLDS_OBJECT(root) ? json_node_get_object(root) : NULL;
    const char *kind = string_member(message, "kind");
    const char *channel = string_member(message, "channel");
    const char *payload = string_member(message, "payload");
    if (!kind || !channel || !payload) {
        webkit_script_message_reply_return_error_message(reply, "WPE-Node: unreadable message.");
        return TRUE;
    }

    gboolean is_send = g_str_equal(kind, "send");
    JsonBuilder *builder = begin_message(is_send ? "ipc_send" : "ipc_invoke");
    json_builder_set_member_name(builder, "window_id");
    json_builder_add_int_value(builder, window->id);
    if (!is_send) {
        gint64 call_id = session->next_call_id++;
        PageCall *call = g_new0(PageCall, 1);
        call->reply = webkit_script_message_reply_ref(reply);
        call->context = JSC_CONTEXT(g_object_ref(jsc_value_get_context(value)));
        g_hash_table_insert(session->calls, int64_key(call_id), call);
        json_builder_set_member_name(builder, "call_id");
        json_builder_add_int_value(builder, call_id);
    }
    json_builder_set_member_name(builder, "channel");
    json_builder_add_string_value(builder, channel);
    json_builder_set_member_name(builder, "payload");
    json_builder_add_string_value(builder, payload);
    json_builder_set_member_name(builder, "url");
    const char *url = webkit_web_view_get_uri(window->view);
    json_builder_add_string_value(builder, url ? url : "");
    send_to_app(session, finish_message(builder));

    if (is_send) {
        g_autoptr(JSCValue) null = jsc_value_new_null(jsc_value_get_context(value));
        webkit_script_message_reply_return_value(reply, null);
    }
    return TRUE;
}

// The app's answer to an invoke, as the page reads it: the codec's JSON text.
void answer_page(Session *session, gint64 call_id, const char *reply) {
    PageCall *call = g_hash_table_lookup(session->calls, &call_id);
    if (!call)
        return;
    g_autoptr(JSCValue) value = jsc_value_new_string(call->context, reply ? reply : "");
    webkit_script_message_reply_return_value(call->reply, value);
    g_hash_table_remove(session->calls, &call_id);
}

void session_drop_pending(Session *session) {
    GHashTableIter iter;
    gpointer value;
    g_hash_table_iter_init(&iter, session->calls);
    while (g_hash_table_iter_next(&iter, NULL, &value))
        webkit_script_message_reply_return_error_message(((PageCall *)value)->reply, "The app has ended.");
    g_hash_table_remove_all(session->calls);
    g_hash_table_iter_init(&iter, session->decisions);
    while (g_hash_table_iter_next(&iter, NULL, &value))
        webkit_policy_decision_ignore(value);
    g_hash_table_remove_all(session->decisions);
}

// ============================================================================
// Navigation
// ============================================================================

static void put_decision(Window *window, WebKitPolicyDecision *decision, const char *type, const char *url) {
    Session *session = window->session;
    gint64 decision_id = session->next_decision_id++;
    g_hash_table_insert(session->decisions, int64_key(decision_id), g_object_ref(decision));
    JsonBuilder *builder = begin_message(type);
    json_builder_set_member_name(builder, "window_id");
    json_builder_add_int_value(builder, window->id);
    json_builder_set_member_name(builder, "decision_id");
    json_builder_add_int_value(builder, decision_id);
    json_builder_set_member_name(builder, "url");
    json_builder_add_string_value(builder, url ? url : "");
    send_to_app(session, finish_message(builder));
}

// A page's own navigation goes to the app's will-navigate, and a new window to its window open handler; loads the app
// asked for, reloads and history moves go ahead.
static gboolean on_decide_policy(WebKitWebView *view, WebKitPolicyDecision *decision, WebKitPolicyDecisionType type, Window *window) {
    (void)view;
    if (type == WEBKIT_POLICY_DECISION_TYPE_RESPONSE || !window->session)
        return FALSE;
    WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(WEBKIT_NAVIGATION_POLICY_DECISION(decision));
    const char *url = webkit_uri_request_get_uri(webkit_navigation_action_get_request(action));

    if (type == WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION) {
        put_decision(window, decision, "open_window", url);
        return TRUE;
    }

    WebKitNavigationType navigation = webkit_navigation_action_get_navigation_type(action);
    gboolean own_load = window->allow_next_navigation;
    window->allow_next_navigation = FALSE;
    if (own_load || navigation == WEBKIT_NAVIGATION_TYPE_RELOAD || navigation == WEBKIT_NAVIGATION_TYPE_BACK_FORWARD)
        return FALSE;
    put_decision(window, decision, "will_navigate", url);
    return TRUE;
}

// window.open comes here rather than to a policy decision. The app opens any new window itself, so the page gets no
// window from WebKit; the app's answer to this decision finds nothing to settle.
static WebKitWebView *on_create(WebKitWebView *view, WebKitNavigationAction *action, Window *window) {
    (void)view;
    if (!window->session)
        return NULL;
    Session *session = window->session;
    JsonBuilder *builder = begin_message("open_window");
    json_builder_set_member_name(builder, "window_id");
    json_builder_add_int_value(builder, window->id);
    json_builder_set_member_name(builder, "decision_id");
    json_builder_add_int_value(builder, session->next_decision_id++);
    json_builder_set_member_name(builder, "url");
    const char *url = webkit_uri_request_get_uri(webkit_navigation_action_get_request(action));
    json_builder_add_string_value(builder, url ? url : "");
    send_to_app(session, finish_message(builder));
    return NULL;
}

// The app opens any new window itself, so it always answers a new window's decision with a refusal.
void settle_decision(Session *session, gint64 decision_id, gboolean allow) {
    WebKitPolicyDecision *decision = g_hash_table_lookup(session->decisions, &decision_id);
    if (!decision)
        return;
    if (allow)
        webkit_policy_decision_use(decision);
    else
        webkit_policy_decision_ignore(decision);
    g_hash_table_remove(session->decisions, &decision_id);
}

// ============================================================================
// JavaScript in the page
// ============================================================================

// Script run from here is not the page's eval, so a page whose CSP forbids unsafe-eval still runs it.

typedef struct {
    Window *window;
    gint64 request_id;
    char *code;
} Evaluation;

static void evaluation_free(Evaluation *evaluation) {
    window_unref(evaluation->window);
    g_free(evaluation->code);
    g_free(evaluation);
}
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Evaluation, evaluation_free)

static void answer_evaluation(Evaluation *evaluation, JSCValue *value, GError *error) {
    Session *session = evaluation->window->session;
    if (!session)
        return; // the window closed while the script ran
    if (!value) {
        send_response(session, evaluation->request_id, NULL, error ? error->message : "The script failed");
        return;
    }
    // undefined and functions have no JSON form, and answer with no result, as Electron's undefined does.
    g_autofree char *json = jsc_value_is_undefined(value) ? NULL : jsc_value_to_json(value, 0);
    send_response(session, evaluation->request_id, json ? json_from_string(json, NULL) : NULL, NULL);
}

static void on_evaluated(GObject *source, GAsyncResult *result, gpointer data) {
    g_autoptr(Evaluation) evaluation = data;
    g_autoptr(GError) error = NULL;
    g_autoptr(JSCValue) value = webkit_web_view_evaluate_javascript_finish(WEBKIT_WEB_VIEW(source), result, &error);
    answer_evaluation(evaluation, value, error);
}

// Code that is not an expression fails to compile as one, so it has not run, and runs again as a script.
static void on_called(GObject *source, GAsyncResult *result, gpointer data) {
    g_autoptr(Evaluation) evaluation = data;
    g_autoptr(GError) error = NULL;
    g_autoptr(JSCValue) value = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(source), result, &error);
    if (!value && error && strstr(error->message, "SyntaxError") && evaluation->window->session) {
        WebKitWebView *view = evaluation->window->view;
        const char *code = evaluation->code;
        webkit_web_view_evaluate_javascript(view, code, -1, NULL, NULL, NULL, on_evaluated, g_steal_pointer(&evaluation));
        return;
    }
    answer_evaluation(evaluation, value, error);
}

// The code's value in the page's own scope, awaited first when it is a promise, as Electron's executeJavaScript gives it.
void run_javascript(Window *window, const char *code, gint64 request_id) {
    Evaluation *evaluation = g_new0(Evaluation, 1);
    evaluation->window = window_ref(window);
    evaluation->request_id = request_id;
    evaluation->code = g_strdup(code);
    g_autofree char *body = g_strdup_printf("return await (\n%s\n);", code);
    webkit_web_view_call_async_javascript_function(window->view, body, -1, NULL, NULL, NULL, NULL, on_called, evaluation);
}

static void on_delivered(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    g_autoptr(GError) error = NULL;
    g_autoptr(JSCValue) value = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(source), result, &error);
    if (!value)
        g_debug("A message to the page was not delivered: %s", error ? error->message : "unknown error");
}

// Hands a message from the app to the page's ipcRenderer listeners.
static void deliver_to_page(Window *window, const char *channel, const char *payload) {
    GVariantDict arguments;
    g_variant_dict_init(&arguments, NULL);
    g_variant_dict_insert(&arguments, "channel", "s", channel);
    g_variant_dict_insert(&arguments, "payload", "s", payload);
    webkit_web_view_call_async_javascript_function(window->view, "globalThis.__wpe_node_receive?.(channel, payload);", -1,
                                                   g_variant_dict_end(&arguments), NULL, NULL, NULL, on_delivered, NULL);
}

// ============================================================================
// Commands
// ============================================================================

void window_command(Session *session, JsonObject *message) {
    gint64 id = int_member(message, "window_id", -1);
    JsonObject *command = object_member(message, "command");
    Window *window = g_hash_table_lookup(session->windows, &id);
    const char *kind = string_member(command, "kind");
    if (!window || !kind)
        return;
    g_autoptr(Window) held = window_ref(window);
    WPEToplevel *toplevel = toplevel_of(window);

    if (g_str_equal(kind, "load_url")) {
        const char *url = string_member(command, "url");
        if (url) {
            window->allow_next_navigation = TRUE;
            webkit_web_view_load_uri(window->view, url);
        }
    } else if (g_str_equal(kind, "show") || g_str_equal(kind, "focus") || g_str_equal(kind, "restore")) {
        // WPE cannot raise a toplevel; showing a hidden or minimised one makes a fresh toplevel, which the desktop
        // raises.
        if (!window->visible || window->minimized || window->toplevel_closed || g_str_equal(kind, "show"))
            show_window(window);
    } else if (g_str_equal(kind, "hide")) {
        hide_window(window);
    } else if (g_str_equal(kind, "close") || g_str_equal(kind, "destroy")) {
        window_close(window, TRUE);
    } else if (g_str_equal(kind, "maximize") || g_str_equal(kind, "unmaximize")) {
        window->maximized = g_str_equal(kind, "maximize");
        if (toplevel && window->maximized)
            wpe_toplevel_maximize(toplevel);
        else if (toplevel)
            wpe_toplevel_unmaximize(toplevel);
    } else if (g_str_equal(kind, "minimize")) {
        if (toplevel)
            wpe_toplevel_minimize(toplevel);
        window->minimized = TRUE;
        report_state(window);
    } else if (g_str_equal(kind, "set_fullscreen")) {
        window->fullscreen = bool_member(command, "fullscreen", FALSE);
        if (toplevel && window->fullscreen)
            wpe_toplevel_fullscreen(toplevel);
        else if (toplevel)
            wpe_toplevel_unfullscreen(toplevel);
        if (!toplevel)
            report_state(window);
    } else if (g_str_equal(kind, "set_title")) {
        const char *title = string_member(command, "title");
        if (title) {
            g_free(window->title);
            window->title = g_strdup(title);
            if (toplevel)
                wpe_toplevel_set_title(toplevel, title);
        }
    } else if (g_str_equal(kind, "set_background")) {
        WebKitColor background;
        const char *color = string_member(command, "color");
        if (color && webkit_color_parse(&background, color))
            webkit_web_view_set_background_color(window->view, &background);
    } else if (g_str_equal(kind, "set_size")) {
        window->width = (int)CLAMP(int_member(command, "width", window->width), 1, 16384);
        window->height = (int)CLAMP(int_member(command, "height", window->height), 1, 16384);
        if (toplevel)
            wpe_toplevel_resize(toplevel, window->width, window->height);
        else if (wpe_view_of(window))
            wpe_view_resized(wpe_view_of(window), window->width, window->height);
    } else if (g_str_equal(kind, "set_input_region")) {
        JsonArray *rects = array_member(command, "rects");
        g_clear_pointer(&window->input_region, g_array_unref);
        if (rects) {
            window->input_region = g_array_new(FALSE, FALSE, sizeof(WPERectangle));
            for (guint index = 0; index < json_array_get_length(rects); index++) {
                JsonNode *node = json_array_get_element(rects, index);
                JsonObject *rect = JSON_NODE_HOLDS_OBJECT(node) ? json_node_get_object(node) : NULL;
                WPERectangle value = {(int)int_member(rect, "x", 0), (int)int_member(rect, "y", 0), (int)CLAMP(int_member(rect, "width", 0), 0, 16384),
                                      (int)CLAMP(int_member(rect, "height", 0), 0, 16384)};
                if (rect && value.width > 0 && value.height > 0)
                    g_array_append_val(window->input_region, value);
            }
        }
        apply_input_region(window);
    } else if (g_str_equal(kind, "set_layer")) {
        // Settings the current layer surface can take are applied to it; a change of layer, or between a layer and an
        // ordinary window, takes a fresh toplevel, which keeps the page.
        read_layer(window, object_member(command, "layer"));
        gboolean in_place = FALSE;
#ifdef HAVE_WPE_TOPLEVEL_ROLES
        if (toplevel && WPE_IS_TOPLEVEL_WAYLAND(toplevel) && wpe_toplevel_wayland_is_layer_surface(WPE_TOPLEVEL_WAYLAND(toplevel)) &&
            window->layer == window->toplevel_layer) {
            WPEToplevelWayland *shell = WPE_TOPLEVEL_WAYLAND(toplevel);
            wpe_toplevel_wayland_set_layer_anchor(shell, window->layer_anchor);
            wpe_toplevel_wayland_set_layer_exclusive_zone(shell, window->layer_exclusive_zone);
            wpe_toplevel_wayland_set_layer_keyboard_interactivity(shell, window->layer_keyboard);
            wpe_toplevel_wayland_set_layer_margin(shell, window->layer_margin[0], window->layer_margin[1], window->layer_margin[2], window->layer_margin[3]);
            in_place = TRUE;
        }
#endif
        if (!in_place && toplevel && window->layer != window->toplevel_layer) {
            detach_toplevel(window);
            attach_toplevel(window);
        }
    } else if (g_str_equal(kind, "set_min_size")) {
        // WPE toplevels have no minimum size.
    } else if (g_str_equal(kind, "reload")) {
        webkit_web_view_reload(window->view);
    } else if (g_str_equal(kind, "open_developer_tools")) {
        // WPE has no inspector window; with developer extras on, WEBKIT_INSPECTOR_HTTP_SERVER serves one to a browser.
        webkit_settings_set_enable_developer_extras(webkit_web_view_get_settings(window->view), TRUE);
    } else if (g_str_equal(kind, "send")) {
        const char *channel = string_member(command, "channel");
        const char *payload = string_member(command, "payload");
        if (channel && payload)
            deliver_to_page(window, channel, payload);
    } else {
        g_debug("%s: window command %s is not handled", session->name, kind);
    }
}
