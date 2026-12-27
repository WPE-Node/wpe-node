/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The desktop around the windows: its session bus, its screens, and its light or dark choice, read from the settings
// portal.

#include "daemon.h"

static gboolean system_dark = FALSE;
static Session *themed_session = NULL; // borrowed; cleared when that session ends

// ============================================================================
// The session bus
// ============================================================================

// GIO finds the bus from DBUS_SESSION_BUS_ADDRESS or $XDG_RUNTIME_DIR/bus; without either it would try to launch one.
gboolean has_session_bus(void) {
    if (g_getenv("DBUS_SESSION_BUS_ADDRESS"))
        return TRUE;
    g_autofree char *socket = g_build_filename(g_get_user_runtime_dir(), "bus", NULL);
    return g_file_test(socket, G_FILE_TEST_EXISTS);
}

GDBusConnection *new_bus_connection(GError **error) {
    if (!has_session_bus()) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_NOT_FOUND, "There is no session bus");
        return NULL;
    }
    g_autofree char *address = g_dbus_address_get_for_bus_sync(G_BUS_TYPE_SESSION, NULL, error);
    if (!address)
        return NULL;
    GDBusConnectionFlags flags = G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT | G_DBUS_CONNECTION_FLAGS_MESSAGE_BUS_CONNECTION;
    return g_dbus_connection_new_for_address_sync(address, flags, NULL, NULL, error);
}

// ============================================================================
// Displays
// ============================================================================

static void add_rectangle(JsonBuilder *builder, const char *name, int x, int y, int width, int height) {
    json_builder_set_member_name(builder, name);
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "x");
    json_builder_add_int_value(builder, x);
    json_builder_set_member_name(builder, "y");
    json_builder_add_int_value(builder, y);
    json_builder_set_member_name(builder, "width");
    json_builder_add_int_value(builder, width);
    json_builder_set_member_name(builder, "height");
    json_builder_add_int_value(builder, height);
    json_builder_end_object(builder);
}

// Each screen as Electron's Display describes it; Wayland gives no work area, so it is the whole screen.
JsonNode *list_displays(void) {
    g_autoptr(JsonBuilder) builder = json_builder_new();
    json_builder_begin_array(builder);
    WPEDisplay *display = wpe_display_get_default();
    guint count = display ? wpe_display_get_n_screens(display) : 0;
    for (guint index = 0; index < count; index++) {
        WPEScreen *screen = wpe_display_get_screen(display, index);
        if (!screen)
            continue;
        int x = wpe_screen_get_x(screen), y = wpe_screen_get_y(screen);
        int width = wpe_screen_get_width(screen), height = wpe_screen_get_height(screen);
        json_builder_begin_object(builder);
        json_builder_set_member_name(builder, "id");
        json_builder_add_int_value(builder, wpe_screen_get_id(screen));
        add_rectangle(builder, "bounds", x, y, width, height);
        add_rectangle(builder, "work_area", x, y, width, height);
        json_builder_set_member_name(builder, "scale_factor");
        json_builder_add_double_value(builder, wpe_screen_get_scale(screen));
        json_builder_set_member_name(builder, "is_primary");
        json_builder_add_boolean_value(builder, index == 0);
        json_builder_end_object(builder);
    }
    json_builder_end_array(builder);
    return json_builder_get_root(builder);
}

static void send_displays(Session *session, gpointer data) {
    (void)data;
    JsonBuilder *builder = begin_message("displays");
    json_builder_set_member_name(builder, "displays");
    json_builder_add_value(builder, list_displays());
    send_to_app(session, finish_message(builder));
}

static void on_screens_changed(WPEDisplay *display, WPEScreen *screen, gpointer data) {
    (void)display;
    (void)screen;
    (void)data;
    foreach_session(send_displays, NULL);
}

// ============================================================================
// Theme
// ============================================================================

static void apply_theme(void) {
    ThemeSource theme = themed_session ? themed_session->theme : THEME_SYSTEM;
    gboolean dark = theme == THEME_DARK || (theme == THEME_SYSTEM && system_dark);
    WPEDisplay *display = wpe_display_get_default();
    WPESettings *settings = display ? wpe_display_get_settings(display) : NULL;
    g_autoptr(GError) error = NULL;
    if (settings && !wpe_settings_set_boolean(settings, WPE_SETTING_DARK_MODE, dark, WPE_SETTINGS_SOURCE_APPLICATION, &error))
        g_debug("Could not set the dark look: %s", error->message);
}

gboolean desktop_system_dark(void) { return system_dark; }

void set_session_theme(Session *session, ThemeSource theme) {
    session->theme = theme;
    // Until a window has focus, the app that last chose a look has it.
    if (!themed_session)
        themed_session = session;
    if (session == themed_session)
        apply_theme();
}

void follow_focus(Session *session) {
    if (session == themed_session)
        return;
    themed_session = session;
    apply_theme();
}

void forget_session_theme(Session *session) {
    if (session != themed_session)
        return;
    themed_session = NULL;
    apply_theme();
}

static void send_system_theme(Session *session, gpointer data) {
    (void)data;
    JsonBuilder *builder = begin_message("system_theme");
    json_builder_set_member_name(builder, "system_dark");
    json_builder_add_boolean_value(builder, system_dark);
    send_to_app(session, finish_message(builder));
}

// The portal's color-scheme: 1 is dark, 2 light, 0 no preference.
static gboolean color_scheme_is_dark(GVariant *value) {
    g_autoptr(GVariant) inner = value && g_variant_is_of_type(value, G_VARIANT_TYPE_VARIANT) ? g_variant_get_variant(value) : g_variant_ref(value);
    return inner && g_variant_is_of_type(inner, G_VARIANT_TYPE_UINT32) && g_variant_get_uint32(inner) == 1;
}

static void on_setting_changed(GDBusConnection *bus, const char *sender, const char *path, const char *interface, const char *signal,
                               GVariant *parameters, gpointer data) {
    (void)bus;
    (void)sender;
    (void)path;
    (void)interface;
    (void)signal;
    (void)data;
    const char *namespace_name = NULL, *key = NULL;
    g_autoptr(GVariant) value = NULL;
    g_variant_get(parameters, "(&s&sv)", &namespace_name, &key, &value);
    if (g_strcmp0(namespace_name, "org.freedesktop.appearance") != 0 || g_strcmp0(key, "color-scheme") != 0)
        return;
    system_dark = color_scheme_is_dark(value);
    apply_theme();
    foreach_session(send_system_theme, NULL);
}

// Phosh, GNOME, KDE and most portals serve the desktop's choice; with no session bus or portal it stays light.
static void read_system_theme(void) {
    g_autoptr(GError) error = NULL;
    GDBusConnection *bus = has_session_bus() ? g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, &error) : NULL;
    if (!bus) {
        g_debug("No session bus for the desktop's theme: %s", error ? error->message : "none");
        return;
    }
    g_autoptr(GVariant) reply = g_dbus_connection_call_sync(bus, "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
                                                            "org.freedesktop.portal.Settings", "ReadOne",
                                                            g_variant_new("(ss)", "org.freedesktop.appearance", "color-scheme"),
                                                            G_VARIANT_TYPE("(v)"), G_DBUS_CALL_FLAGS_NONE, 1000, NULL, NULL);
    if (reply) {
        g_autoptr(GVariant) value = g_variant_get_child_value(reply, 0);
        system_dark = color_scheme_is_dark(value);
    }
    g_dbus_connection_signal_subscribe(bus, "org.freedesktop.portal.Desktop", "org.freedesktop.portal.Settings", "SettingChanged",
                                       "/org/freedesktop/portal/desktop", NULL, G_DBUS_SIGNAL_FLAGS_NONE, on_setting_changed, NULL, NULL);
    // The bus stays open for the life of the daemon.
}

void desktop_start(void) {
    power_start();
    read_system_theme();
    apply_theme();
    WPEDisplay *display = wpe_display_get_default();
    g_debug("WPE display: %s", display ? G_OBJECT_TYPE_NAME(display) : "none");
    if (display) {
        // A view would otherwise get a toplevel of WPE's own the moment it is made, which the compositor sees open and
        // close (with the process's app id, not the app's) before the window's own toplevel, or layer surface, replaces it.
        WPESettings *settings = wpe_display_get_settings(display);
        g_autoptr(GError) error = NULL;
        if (settings && !wpe_settings_set_boolean(settings, WPE_SETTING_CREATE_VIEWS_WITH_A_TOPLEVEL, FALSE,
                                                  WPE_SETTINGS_SOURCE_APPLICATION, &error))
            g_warning("Could not stop WPE making a toplevel per view: %s", error->message);
        g_signal_connect(display, "screen-added", G_CALLBACK(on_screens_changed), NULL);
        g_signal_connect(display, "screen-removed", G_CALLBACK(on_screens_changed), NULL);
    }
}
