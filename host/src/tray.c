/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Apps' tray items, as StatusNotifierItems with a com.canonical.dbusmenu context menu, the way KDE, waybar, GNOME's
// AppIndicator extension and most panels show them. An app sets an item with `set_tray` (the whole spec: icon, tooltip,
// title and menu, a plain tree) and removes it with `remove_tray`; clicks come back as `tray_event`s. Each item is an
// object on the daemon's session bus connection, registered with the StatusNotifierWatcher by its path, and again
// whenever a watcher (a panel) starts. Each item has a bus connection of its own, since panels forget an item only when
// its connection's name goes away.

#include "daemon.h"

#include <string.h>

#define ITEM_INTERFACE "org.kde.StatusNotifierItem"
#define MENU_INTERFACE "com.canonical.dbusmenu"
#define WATCHER "org.kde.StatusNotifierWatcher"

typedef struct {
    Session *session; // borrowed; trays end with their session
    GDBusConnection *connection;
    gint64 id;
    char *path;
    char *menu_path;
    char *icon_theme_path; // the icon's folder and name, which panels look up; no image needs decoding here
    char *icon_name;
    char *tooltip;
    char *title;
    JsonNode *menu; // the spec's menu: an array of items
    guint32 revision;
    guint item_registration;
    guint menu_registration;
} Tray;

static GDBusConnection *bus; // the daemon's own, which watches for the watcher
static GPtrArray *trays; // Tray*, owned
static guint next_tray_number = 1;
static GDBusNodeInfo *item_info;
static GDBusNodeInfo *menu_info;

static const char item_xml[] =
    "<node><interface name='" ITEM_INTERFACE "'>"
    "<property name='Category' type='s' access='read'/><property name='Id' type='s' access='read'/>"
    "<property name='Title' type='s' access='read'/><property name='Status' type='s' access='read'/>"
    "<property name='WindowId' type='i' access='read'/><property name='IconThemePath' type='s' access='read'/>"
    "<property name='IconName' type='s' access='read'/><property name='IconPixmap' type='a(iiay)' access='read'/>"
    "<property name='OverlayIconName' type='s' access='read'/><property name='OverlayIconPixmap' type='a(iiay)' access='read'/>"
    "<property name='AttentionIconName' type='s' access='read'/><property name='AttentionIconPixmap' type='a(iiay)' access='read'/>"
    "<property name='AttentionMovieName' type='s' access='read'/><property name='ToolTip' type='(sa(iiay)ss)' access='read'/>"
    "<property name='ItemIsMenu' type='b' access='read'/><property name='Menu' type='o' access='read'/>"
    "<method name='ContextMenu'><arg type='i' direction='in'/><arg type='i' direction='in'/></method>"
    "<method name='Activate'><arg type='i' direction='in'/><arg type='i' direction='in'/></method>"
    "<method name='SecondaryActivate'><arg type='i' direction='in'/><arg type='i' direction='in'/></method>"
    "<method name='Scroll'><arg type='i' direction='in'/><arg type='s' direction='in'/></method>"
    "<signal name='NewTitle'/><signal name='NewIcon'/><signal name='NewAttentionIcon'/><signal name='NewOverlayIcon'/>"
    "<signal name='NewToolTip'/><signal name='NewStatus'><arg type='s'/></signal>"
    "</interface></node>";

static const char menu_xml[] =
    "<node><interface name='" MENU_INTERFACE "'>"
    "<property name='Version' type='u' access='read'/><property name='TextDirection' type='s' access='read'/>"
    "<property name='Status' type='s' access='read'/><property name='IconThemePath' type='as' access='read'/>"
    "<method name='GetLayout'><arg type='i' direction='in'/><arg type='i' direction='in'/><arg type='as' direction='in'/>"
    "<arg type='u' direction='out'/><arg type='(ia{sv}av)' direction='out'/></method>"
    "<method name='GetGroupProperties'><arg type='ai' direction='in'/><arg type='as' direction='in'/>"
    "<arg type='a(ia{sv})' direction='out'/></method>"
    "<method name='GetProperty'><arg type='i' direction='in'/><arg type='s' direction='in'/><arg type='v' direction='out'/></method>"
    "<method name='Event'><arg type='i' direction='in'/><arg type='s' direction='in'/><arg type='v' direction='in'/>"
    "<arg type='u' direction='in'/></method>"
    "<method name='EventGroup'><arg type='a(isvu)' direction='in'/><arg type='ai' direction='out'/></method>"
    "<method name='AboutToShow'><arg type='i' direction='in'/><arg type='b' direction='out'/></method>"
    "<method name='AboutToShowGroup'><arg type='ai' direction='in'/><arg type='ai' direction='out'/><arg type='ai' direction='out'/></method>"
    "<signal name='ItemsPropertiesUpdated'><arg type='a(ia{sv})'/><arg type='a(ias)'/></signal>"
    "<signal name='LayoutUpdated'><arg type='u'/><arg type='i'/></signal>"
    "<signal name='ItemActivationRequested'><arg type='i'/><arg type='u'/></signal>"
    "</interface></node>";

// ============================================================================
// Events to the app
// ============================================================================

static void send_tray_event(Tray *tray, const char *kind, gint64 item_id) {
    if (!tray->session)
        return;
    JsonBuilder *builder = begin_message("tray_event");
    json_builder_set_member_name(builder, "tray_id");
    json_builder_add_int_value(builder, tray->id);
    json_builder_set_member_name(builder, "kind");
    json_builder_add_string_value(builder, kind);
    if (item_id >= 0) {
        json_builder_set_member_name(builder, "item_id");
        json_builder_add_int_value(builder, item_id);
    }
    send_to_app(tray->session, finish_message(builder));
}

// ============================================================================
// The menu
// ============================================================================

static JsonObject *find_item(JsonArray *items, gint64 id) {
    for (guint index = 0; items && index < json_array_get_length(items); index++) {
        JsonNode *node = json_array_get_element(items, index);
        JsonObject *item = JSON_NODE_HOLDS_OBJECT(node) ? json_node_get_object(node) : NULL;
        if (!item)
            continue;
        if (int_member(item, "id", -1) == id)
            return item;
        JsonObject *found = find_item(array_member(item, "submenu"), id);
        if (found)
            return found;
    }
    return NULL;
}

static GVariant *item_properties(JsonObject *item) {
    GVariantBuilder properties;
    g_variant_builder_init(&properties, G_VARIANT_TYPE("a{sv}"));
    const char *type = string_member(item, "type");
    if (g_strcmp0(type, "separator") == 0) {
        g_variant_builder_add(&properties, "{sv}", "type", g_variant_new_string("separator"));
        return g_variant_builder_end(&properties);
    }
    const char *label = string_member(item, "label");
    g_variant_builder_add(&properties, "{sv}", "label", g_variant_new_string(label ? label : ""));
    g_variant_builder_add(&properties, "{sv}", "enabled", g_variant_new_boolean(bool_member(item, "enabled", TRUE)));
    if (g_strcmp0(type, "checkbox") == 0 || g_strcmp0(type, "radio") == 0) {
        g_variant_builder_add(&properties, "{sv}", "toggle-type", g_variant_new_string(g_str_equal(type, "checkbox") ? "checkmark" : "radio"));
        g_variant_builder_add(&properties, "{sv}", "toggle-state", g_variant_new_int32(bool_member(item, "checked", FALSE) ? 1 : 0));
    }
    if (g_strcmp0(type, "submenu") == 0)
        g_variant_builder_add(&properties, "{sv}", "children-display", g_variant_new_string("submenu"));
    return g_variant_builder_end(&properties);
}

// An item and, depth levels down (-1 for all), its children, as dbusmenu's (ia{sv}av).
static GVariant *layout_of(gint64 id, JsonObject *item, JsonArray *children, int depth) {
    GVariantBuilder nested;
    g_variant_builder_init(&nested, G_VARIANT_TYPE("av"));
    for (guint index = 0; depth != 0 && children && index < json_array_get_length(children); index++) {
        JsonNode *node = json_array_get_element(children, index);
        JsonObject *child = JSON_NODE_HOLDS_OBJECT(node) ? json_node_get_object(node) : NULL;
        if (child)
            g_variant_builder_add(&nested, "v", layout_of(int_member(child, "id", 0), child, array_member(child, "submenu"), depth < 0 ? -1 : depth - 1));
    }
    GVariant *properties;
    if (item) {
        properties = item_properties(item);
    } else {
        GVariantBuilder root;
        g_variant_builder_init(&root, G_VARIANT_TYPE("a{sv}"));
        g_variant_builder_add(&root, "{sv}", "children-display", g_variant_new_string("submenu"));
        properties = g_variant_builder_end(&root);
    }
    return g_variant_new("(i@a{sv}av)", (gint32)id, properties, &nested);
}

static JsonArray *menu_items(Tray *tray) { return tray->menu && JSON_NODE_HOLDS_ARRAY(tray->menu) ? json_node_get_array(tray->menu) : NULL; }

static void on_menu_call(GDBusConnection *connection, const char *sender, const char *path, const char *interface, const char *method,
                         GVariant *parameters, GDBusMethodInvocation *invocation, gpointer data) {
    (void)connection, (void)sender, (void)path, (void)interface;
    Tray *tray = data;
    JsonArray *items = menu_items(tray);
    if (g_str_equal(method, "GetLayout")) {
        gint32 parent, depth;
        g_variant_get(parameters, "(ii^a&s)", &parent, &depth, NULL);
        JsonObject *item = parent ? find_item(items, parent) : NULL;
        if (parent && !item) {
            g_dbus_method_invocation_return_dbus_error(invocation, "com.canonical.dbusmenu.Error", "No such item");
            return;
        }
        GVariant *layout = layout_of(parent, item, item ? array_member(item, "submenu") : items, depth);
        g_dbus_method_invocation_return_value(invocation, g_variant_new("(u@(ia{sv}av))", tray->revision, layout));
    } else if (g_str_equal(method, "GetGroupProperties")) {
        g_autoptr(GVariantIter) ids = NULL;
        g_variant_get(parameters, "(ai^a&s)", &ids, NULL);
        GVariantBuilder result;
        g_variant_builder_init(&result, G_VARIANT_TYPE("a(ia{sv})"));
        gint32 id;
        while (g_variant_iter_next(ids, "i", &id)) {
            JsonObject *item = find_item(items, id);
            if (item)
                g_variant_builder_add(&result, "(i@a{sv})", id, item_properties(item));
        }
        g_dbus_method_invocation_return_value(invocation, g_variant_new("(a(ia{sv}))", &result));
    } else if (g_str_equal(method, "GetProperty")) {
        gint32 id;
        const char *name;
        g_variant_get(parameters, "(i&s)", &id, &name);
        JsonObject *item = find_item(items, id);
        g_autoptr(GVariant) properties = item ? g_variant_ref_sink(item_properties(item)) : NULL;
        g_autoptr(GVariant) value = properties ? g_variant_lookup_value(properties, name, NULL) : NULL;
        if (value)
            g_dbus_method_invocation_return_value(invocation, g_variant_new("(v)", value));
        else
            g_dbus_method_invocation_return_dbus_error(invocation, "com.canonical.dbusmenu.Error", "No such property");
    } else if (g_str_equal(method, "Event") || g_str_equal(method, "EventGroup")) {
        GVariantBuilder errors;
        g_variant_builder_init(&errors, G_VARIANT_TYPE("ai"));
        g_autoptr(GVariant) events = g_str_equal(method, "Event") ? NULL : g_variant_get_child_value(parameters, 0);
        gsize count = events ? g_variant_n_children(events) : 1;
        for (gsize index = 0; index < count; index++) {
            g_autoptr(GVariant) event = events ? g_variant_get_child_value(events, index) : g_variant_ref(parameters);
            gint32 id;
            const char *kind;
            g_variant_get(event, "(i&svu)", &id, &kind, NULL, NULL);
            if (!find_item(items, id))
                g_variant_builder_add(&errors, "i", id);
            else if (g_str_equal(kind, "clicked"))
                send_tray_event(tray, "menu_click", id);
        }
        if (events)
            g_dbus_method_invocation_return_value(invocation, g_variant_new("(ai)", &errors));
        else {
            g_variant_builder_clear(&errors);
            g_dbus_method_invocation_return_value(invocation, NULL);
        }
    } else if (g_str_equal(method, "AboutToShow")) {
        g_dbus_method_invocation_return_value(invocation, g_variant_new("(b)", FALSE));
    } else if (g_str_equal(method, "AboutToShowGroup")) {
        g_dbus_method_invocation_return_value(invocation, g_variant_new("(@ai@ai)", g_variant_new_array(G_VARIANT_TYPE_INT32, NULL, 0),
                                                                        g_variant_new_array(G_VARIANT_TYPE_INT32, NULL, 0)));
    } else {
        g_dbus_method_invocation_return_dbus_error(invocation, "org.freedesktop.DBus.Error.UnknownMethod", method);
    }
}

static GVariant *on_menu_property(GDBusConnection *connection, const char *sender, const char *path, const char *interface, const char *name,
                                  GError **error, gpointer data) {
    (void)connection, (void)sender, (void)path, (void)interface, (void)error;
    Tray *tray = data;
    if (g_str_equal(name, "Version"))
        return g_variant_new_uint32(3);
    if (g_str_equal(name, "TextDirection"))
        return g_variant_new_string("ltr");
    if (g_str_equal(name, "Status"))
        return g_variant_new_string("normal");
    const char *folders[] = {tray->icon_theme_path ? tray->icon_theme_path : "", NULL};
    return g_variant_new_strv(folders, tray->icon_theme_path ? 1 : 0);
}

// ============================================================================
// The item
// ============================================================================

static void on_item_call(GDBusConnection *connection, const char *sender, const char *path, const char *interface, const char *method,
                         GVariant *parameters, GDBusMethodInvocation *invocation, gpointer data) {
    (void)connection, (void)sender, (void)path, (void)interface, (void)parameters;
    Tray *tray = data;
    if (g_str_equal(method, "Activate"))
        send_tray_event(tray, "click", -1);
    else if (g_str_equal(method, "ContextMenu"))
        send_tray_event(tray, "right_click", -1);
    g_dbus_method_invocation_return_value(invocation, NULL);
}

static GVariant *empty_pixmaps(void) { return g_variant_new_array(G_VARIANT_TYPE("(iiay)"), NULL, 0); }

static GVariant *on_item_property(GDBusConnection *connection, const char *sender, const char *path, const char *interface, const char *name,
                                  GError **error, gpointer data) {
    (void)connection, (void)sender, (void)path, (void)interface, (void)error;
    Tray *tray = data;
    const char *app = tray->session ? (tray->session->app ? tray->session->app : g_get_prgname()) : "";
    if (g_str_equal(name, "Category"))
        return g_variant_new_string("ApplicationStatus");
    if (g_str_equal(name, "Id"))
        return g_variant_new_string(app);
    if (g_str_equal(name, "Title"))
        return g_variant_new_string(tray->title && *tray->title ? tray->title : (tray->session ? tray->session->name : ""));
    if (g_str_equal(name, "Status"))
        return g_variant_new_string("Active");
    if (g_str_equal(name, "WindowId"))
        return g_variant_new_int32(0);
    if (g_str_equal(name, "IconThemePath"))
        return g_variant_new_string(tray->icon_theme_path ? tray->icon_theme_path : "");
    if (g_str_equal(name, "IconName"))
        return g_variant_new_string(tray->icon_name ? tray->icon_name : app);
    if (g_str_equal(name, "ToolTip"))
        return g_variant_new("(s@a(iiay)ss)", "", empty_pixmaps(), tray->tooltip ? tray->tooltip : "", "");
    if (g_str_equal(name, "ItemIsMenu"))
        return g_variant_new_boolean(FALSE);
    if (g_str_equal(name, "Menu"))
        return g_variant_new_object_path(tray->menu_path);
    if (g_str_has_suffix(name, "Pixmap"))
        return empty_pixmaps();
    return g_variant_new_string("");
}

static void emit(Tray *tray, const char *path, const char *interface, const char *signal, GVariant *parameters) {
    g_dbus_connection_emit_signal(tray->connection, NULL, path, interface, signal, parameters, NULL);
}

static void register_with_watcher(Tray *tray) {
    g_dbus_connection_call(tray->connection, WATCHER, "/StatusNotifierWatcher", WATCHER, "RegisterStatusNotifierItem", g_variant_new("(s)", tray->path), NULL,
                           G_DBUS_CALL_FLAGS_NONE, 2000, NULL, NULL, NULL);
}

static void on_watcher_appeared(GDBusConnection *connection, const char *name, const char *owner, gpointer data) {
    (void)connection, (void)name, (void)owner, (void)data;
    // A panel that starts (or restarts) knows no items yet.
    for (guint index = 0; trays && index < trays->len; index++)
        register_with_watcher(g_ptr_array_index(trays, index));
}

// ============================================================================
// Setting and removing
// ============================================================================

static void tray_free(Tray *tray) {
    if (tray->item_registration)
        g_dbus_connection_unregister_object(tray->connection, tray->item_registration);
    if (tray->menu_registration)
        g_dbus_connection_unregister_object(tray->connection, tray->menu_registration);
    if (tray->connection) {
        g_dbus_connection_close(tray->connection, NULL, NULL, NULL);
        g_object_unref(tray->connection);
    }
    g_free(tray->path);
    g_free(tray->menu_path);
    g_free(tray->icon_theme_path);
    g_free(tray->icon_name);
    g_free(tray->tooltip);
    g_free(tray->title);
    if (tray->menu)
        json_node_unref(tray->menu);
    g_free(tray);
}

static Tray *find_tray(Session *session, gint64 id) {
    for (guint index = 0; trays && index < trays->len; index++) {
        Tray *tray = g_ptr_array_index(trays, index);
        if (tray->session == session && tray->id == id)
            return tray;
    }
    return NULL;
}

static gboolean ensure_bus(void) {
    if (bus)
        return TRUE;
    g_autoptr(GError) error = NULL;
    if (!g_getenv("DBUS_SESSION_BUS_ADDRESS")) {
        g_autofree char *socket = g_build_filename(g_get_user_runtime_dir(), "bus", NULL);
        if (!g_file_test(socket, G_FILE_TEST_EXISTS))
            return FALSE;
    }
    bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, &error);
    if (!bus) {
        g_debug("No session bus for tray items: %s", error->message);
        return FALSE;
    }
    item_info = g_dbus_node_info_new_for_xml(item_xml, NULL);
    menu_info = g_dbus_node_info_new_for_xml(menu_xml, NULL);
    trays = g_ptr_array_new_with_free_func((GDestroyNotify)tray_free);
    g_bus_watch_name_on_connection(bus, WATCHER, G_BUS_NAME_WATCHER_FLAGS_NONE, on_watcher_appeared, NULL, NULL, NULL);
    return TRUE;
}

static const GDBusInterfaceVTable item_vtable = {.method_call = on_item_call, .get_property = on_item_property};
static const GDBusInterfaceVTable menu_vtable = {.method_call = on_menu_call, .get_property = on_menu_property};

// `{ id, icon?, tooltip, title, menu }`: a new item, or the whole of one the app set before. Answers where the item is
// on the bus, `{ service, path }`, or NULL with error set.
JsonNode *set_tray(Session *session, JsonObject *spec, GError **error) {
    gint64 id = int_member(spec, "id", -1);
    if (id < 0) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_INVALID_ARGUMENT, "A tray item needs an id");
        return NULL;
    }
    if (!ensure_bus()) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_NOT_FOUND, "There is no session bus for tray items");
        return NULL;
    }
    Tray *tray = find_tray(session, id);
    gboolean is_new = !tray;
    if (is_new) {
        tray = g_new0(Tray, 1);
        tray->session = session;
        tray->id = id;
        guint number = next_tray_number++;
        tray->path = g_strdup_printf("/org/wpe_node/tray/%u", number);
        tray->menu_path = g_strdup_printf("/org/wpe_node/tray/%u/menu", number);
    }
    const char *icon = string_member(spec, "icon");
    g_clear_pointer(&tray->icon_theme_path, g_free);
    g_clear_pointer(&tray->icon_name, g_free);
    if (icon && *icon) {
        tray->icon_theme_path = g_path_get_dirname(icon);
        g_autofree char *base = g_path_get_basename(icon);
        char *dot = strrchr(base, '.');
        if (dot)
            *dot = '\0';
        tray->icon_name = g_strdup(base);
    }
    g_free(tray->tooltip);
    tray->tooltip = g_strdup(string_member(spec, "tooltip"));
    g_free(tray->title);
    tray->title = g_strdup(string_member(spec, "title"));
    if (tray->menu)
        json_node_unref(tray->menu);
    JsonNode *menu = json_object_get_member(spec, "menu");
    tray->menu = menu ? json_node_ref(menu) : json_node_init_array(json_node_alloc(), json_array_new());
    tray->revision++;

    if (is_new) {
        g_autofree char *address = g_dbus_address_get_for_bus_sync(G_BUS_TYPE_SESSION, NULL, error);
        tray->connection = address ? g_dbus_connection_new_for_address_sync(address, G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT |
                                                                                         G_DBUS_CONNECTION_FLAGS_MESSAGE_BUS_CONNECTION,
                                                                            NULL, NULL, error)
                                   : NULL;
        if (tray->connection)
            tray->item_registration = g_dbus_connection_register_object(tray->connection, tray->path, item_info->interfaces[0], &item_vtable, tray, NULL, error);
        if (tray->item_registration)
            tray->menu_registration = g_dbus_connection_register_object(tray->connection, tray->menu_path, menu_info->interfaces[0], &menu_vtable, tray, NULL, error);
        if (!tray->menu_registration) {
            tray_free(tray);
            return NULL;
        }
        g_ptr_array_add(trays, tray);
        register_with_watcher(tray);
    } else {
        emit(tray, tray->path, ITEM_INTERFACE, "NewIcon", NULL);
        emit(tray, tray->path, ITEM_INTERFACE, "NewToolTip", NULL);
        emit(tray, tray->path, ITEM_INTERFACE, "NewTitle", NULL);
        emit(tray, tray->menu_path, MENU_INTERFACE, "LayoutUpdated", g_variant_new("(ui)", tray->revision, 0));
    }
    JsonBuilder *builder = json_builder_new();
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "service");
    json_builder_add_string_value(builder, g_dbus_connection_get_unique_name(tray->connection));
    json_builder_set_member_name(builder, "path");
    json_builder_add_string_value(builder, tray->path);
    json_builder_end_object(builder);
    JsonNode *address = json_builder_get_root(builder);
    g_object_unref(builder);
    return address;
}

void remove_tray(Session *session, gint64 id) {
    Tray *tray = find_tray(session, id);
    if (tray)
        g_ptr_array_remove(trays, tray);
}

void trays_session_ended(Session *session) {
    for (guint index = trays ? trays->len : 0; index > 0; index--) {
        Tray *tray = g_ptr_array_index(trays, index - 1);
        if (tray->session == session)
            g_ptr_array_remove_index(trays, index - 1);
    }
}
