/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Power and idle, from the system bus: logind says when the machine sleeps or shuts down and whether this session is
// locked or idle, and UPower whether it runs on battery. Every app hears the state as `power_state` (also in `ready`)
// and what happens as `power_event`, which Electron's powerMonitor reports. Without a system bus, or either service,
// the machine is on mains power and the user never idle, as before.

#include "daemon.h"

#include <unistd.h>

#define LOGIND "org.freedesktop.login1"
#define UPOWER "org.freedesktop.UPower"

static GDBusConnection *system_bus;
static char *session_path;
static gboolean on_battery;
static gboolean locked;
static gboolean idle;
static guint64 idle_since_us; // CLOCK_MONOTONIC, as logind gives it and Node's process.hrtime reads it

void add_power_state(JsonBuilder *builder) {
    json_builder_set_member_name(builder, "on_battery");
    json_builder_add_boolean_value(builder, on_battery);
    json_builder_set_member_name(builder, "locked");
    json_builder_add_boolean_value(builder, locked);
    json_builder_set_member_name(builder, "idle");
    json_builder_add_boolean_value(builder, idle);
    json_builder_set_member_name(builder, "idle_since_us");
    json_builder_add_int_value(builder, (gint64)idle_since_us);
}

static void send_state(Session *session, gpointer data) {
    (void)data;
    JsonBuilder *builder = begin_message("power_state");
    add_power_state(builder);
    send_to_app(session, finish_message(builder));
}

static void send_event(Session *session, gpointer data) {
    JsonBuilder *builder = begin_message("power_event");
    json_builder_set_member_name(builder, "event");
    json_builder_add_string_value(builder, data);
    send_to_app(session, finish_message(builder));
}

static void announce(const char *event) {
    g_debug("Power: %s", event);
    foreach_session(send_event, (gpointer)event);
}

// ============================================================================
// logind
// ============================================================================

static void on_manager_signal(GDBusConnection *bus, const char *sender, const char *path, const char *interface, const char *signal,
                              GVariant *parameters, gpointer data) {
    (void)bus, (void)sender, (void)path, (void)interface, (void)data;
    gboolean starting = FALSE;
    if (!g_variant_is_of_type(parameters, G_VARIANT_TYPE("(b)")))
        return;
    g_variant_get(parameters, "(b)", &starting);
    if (g_str_equal(signal, "PrepareForSleep"))
        announce(starting ? "suspend" : "resume");
    else if (g_str_equal(signal, "PrepareForShutdown") && starting)
        announce("shutdown");
}

// Takes what changed of LockedHint, IdleHint and IdleSinceHintMonotonic; answers whether anything did.
static gboolean read_session_properties(GVariant *properties) {
    gboolean changed = FALSE;
    gboolean value;
    guint64 since;
    if (g_variant_lookup(properties, "LockedHint", "b", &value) && value != locked) {
        locked = value;
        announce(locked ? "lock-screen" : "unlock-screen");
        changed = TRUE;
    }
    if (g_variant_lookup(properties, "IdleHint", "b", &value) && value != idle) {
        idle = value;
        changed = TRUE;
    }
    if (g_variant_lookup(properties, "IdleSinceHintMonotonic", "t", &since) && since != idle_since_us) {
        idle_since_us = since;
        changed = TRUE;
    }
    return changed;
}

static void on_properties_changed(GDBusConnection *bus, const char *sender, const char *path, const char *interface, const char *signal,
                                  GVariant *parameters, gpointer data) {
    (void)bus, (void)sender, (void)interface, (void)signal, (void)data;
    const char *changed_interface = NULL;
    g_autoptr(GVariant) changed = NULL;
    if (!g_variant_is_of_type(parameters, G_VARIANT_TYPE("(sa{sv}as)")))
        return;
    g_variant_get(parameters, "(&s@a{sv}^a&s)", &changed_interface, &changed, NULL);
    gboolean differs = FALSE;
    if (g_str_equal(changed_interface, LOGIND ".Session") && g_strcmp0(path, session_path) == 0) {
        differs = read_session_properties(changed);
    } else if (g_str_equal(changed_interface, UPOWER) && g_str_equal(path, "/org/freedesktop/UPower")) {
        gboolean battery;
        if (g_variant_lookup(changed, "OnBattery", "b", &battery) && battery != on_battery) {
            on_battery = battery;
            announce(on_battery ? "on-battery" : "on-ac");
            differs = TRUE;
        }
    }
    if (differs)
        foreach_session(send_state, NULL);
}

static void on_session_properties(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    g_autoptr(GError) error = NULL;
    g_autoptr(GVariant) reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, &error);
    if (!reply) {
        g_debug("No logind session properties: %s", error->message);
        return;
    }
    g_autoptr(GVariant) properties = g_variant_get_child_value(reply, 0);
    // The state as it is now, without the events a change would bring.
    g_variant_lookup(properties, "LockedHint", "b", &locked);
    g_variant_lookup(properties, "IdleHint", "b", &idle);
    g_variant_lookup(properties, "IdleSinceHintMonotonic", "t", &idle_since_us);
    foreach_session(send_state, NULL);
}

static void watch_session(const char *path) {
    g_free(session_path);
    session_path = g_strdup(path);
    g_dbus_connection_signal_subscribe(system_bus, LOGIND, "org.freedesktop.DBus.Properties", "PropertiesChanged", session_path, NULL,
                                       G_DBUS_SIGNAL_FLAGS_NONE, on_properties_changed, NULL, NULL);
    g_dbus_connection_call(system_bus, LOGIND, session_path, "org.freedesktop.DBus.Properties", "GetAll", g_variant_new("(s)", LOGIND ".Session"),
                           G_VARIANT_TYPE("(a{sv})"), G_DBUS_CALL_FLAGS_NONE, 2000, NULL, on_session_properties, NULL);
}

static void on_session_path(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    g_autoptr(GVariant) reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, NULL);
    const char *path = NULL;
    if (reply)
        g_variant_get(reply, "(&o)", &path);
    // A daemon started outside a login session (by a service manager, say) follows the user's display session.
    watch_session(path ? path : "/org/freedesktop/login1/session/auto");
}

// ============================================================================
// UPower
// ============================================================================

static void on_battery_property(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    g_autoptr(GVariant) reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(source), result, NULL);
    if (!reply)
        return;
    g_autoptr(GVariant) value = NULL;
    g_variant_get(reply, "(v)", &value);
    if (g_variant_is_of_type(value, G_VARIANT_TYPE_BOOLEAN) && g_variant_get_boolean(value) != on_battery) {
        on_battery = g_variant_get_boolean(value);
        foreach_session(send_state, NULL);
    }
}

// ============================================================================
// Starting
// ============================================================================

static void on_system_bus(GObject *source, GAsyncResult *result, gpointer data) {
    (void)source, (void)data;
    g_autoptr(GError) error = NULL;
    system_bus = g_bus_get_finish(result, &error);
    if (!system_bus) {
        g_debug("No system bus for power and idle: %s", error->message);
        return;
    }
    g_dbus_connection_signal_subscribe(system_bus, LOGIND, LOGIND ".Manager", NULL, "/org/freedesktop/login1", NULL, G_DBUS_SIGNAL_FLAGS_NONE,
                                       on_manager_signal, NULL, NULL);
    g_dbus_connection_call(system_bus, LOGIND, "/org/freedesktop/login1", LOGIND ".Manager", "GetSessionByPID", g_variant_new("(u)", (guint32)getpid()),
                           G_VARIANT_TYPE("(o)"), G_DBUS_CALL_FLAGS_NONE, 2000, NULL, on_session_path, NULL);
    g_dbus_connection_signal_subscribe(system_bus, UPOWER, "org.freedesktop.DBus.Properties", "PropertiesChanged", "/org/freedesktop/UPower", NULL,
                                       G_DBUS_SIGNAL_FLAGS_NONE, on_properties_changed, NULL, NULL);
    g_dbus_connection_call(system_bus, UPOWER, "/org/freedesktop/UPower", "org.freedesktop.DBus.Properties", "Get", g_variant_new("(ss)", UPOWER, "OnBattery"),
                           G_VARIANT_TYPE("(v)"), G_DBUS_CALL_FLAGS_NONE, 2000, NULL, on_battery_property, NULL);
}

void power_start(void) {
    // GIO looks for the system bus at DBUS_SYSTEM_BUS_ADDRESS or its usual socket, and fails at once without one.
    if (!g_getenv("DBUS_SYSTEM_BUS_ADDRESS") && !g_file_test("/run/dbus/system_bus_socket", G_FILE_TEST_EXISTS)) {
        g_debug("No system bus for power and idle");
        return;
    }
    g_bus_get(G_BUS_TYPE_SYSTEM, NULL, on_system_bus, NULL);
}
