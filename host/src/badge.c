/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The count on an app's icon, as the com.canonical.Unity.LauncherEntry updates that KDE's task manager and Dash to Dock
// read. An app sets it with `set_badge`, which names its desktop file; docks know the app's icon by that.

#include "daemon.h"

#define LAUNCHER_INTERFACE "com.canonical.Unity.LauncherEntry"
#define LAUNCHER_PATH "/com/canonical/unity/launcherentry"
// The name a dock takes on the bus once it listens.
#define DOCK "com.canonical.Unity"

struct _Badge {
    // Kept while the session lasts, even at 0: KDE loses a count whose app has just changed connections.
    GDBusConnection *connection;
    guint dock_watch;
    char *desktop_file;
    gint64 count;
};

// ============================================================================
// Telling the docks
// ============================================================================

static gboolean send_count(Badge *badge, GError **error) {
    g_autofree char *uri = g_strdup_printf("application://%s", badge->desktop_file);
    GVariantBuilder properties;
    g_variant_builder_init(&properties, G_VARIANT_TYPE("a{sv}"));
    g_variant_builder_add(&properties, "{sv}", "count", g_variant_new_int64(badge->count));
    g_variant_builder_add(&properties, "{sv}", "count-visible", g_variant_new_boolean(badge->count > 0));
    return g_dbus_connection_emit_signal(badge->connection, NULL, LAUNCHER_PATH, LAUNCHER_INTERFACE, "Update",
                                         g_variant_new("(sa{sv})", uri, &properties), error);
}

static void take_off(Badge *badge) {
    if (badge->count == 0)
        return;
    badge->count = 0;
    send_count(badge, NULL);
}

// A dock that starts later knows no counts yet, and does not ask for them.
static void on_dock_appeared(GDBusConnection *connection, const char *name, const char *owner, gpointer data) {
    (void)connection, (void)name, (void)owner;
    Badge *badge = data;
    if (badge->count > 0)
        send_count(badge, NULL);
}

// ============================================================================
// Setting and ending
// ============================================================================

static Badge *badge_new(const char *desktop_file, GError **error) {
    GDBusConnection *connection = new_bus_connection(error);
    if (!connection)
        return NULL;
    Badge *badge = g_new0(Badge, 1);
    badge->connection = connection;
    badge->desktop_file = g_strdup(desktop_file);
    badge->dock_watch = g_bus_watch_name_on_connection(connection, DOCK, G_BUS_NAME_WATCHER_FLAGS_NONE, on_dock_appeared, NULL, badge, NULL);
    return badge;
}

static void badge_free(Badge *badge) {
    g_bus_unwatch_name(badge->dock_watch);
    take_off(badge);
    // Closing drops what is not written yet, and a host started for one app exits right after.
    g_dbus_connection_flush_sync(badge->connection, NULL, NULL);
    g_dbus_connection_close(badge->connection, NULL, NULL, NULL);
    g_object_unref(badge->connection);
    g_free(badge->desktop_file);
    g_free(badge);
}

gboolean set_badge(Session *session, const char *desktop_file, gint64 count, GError **error) {
    if (!desktop_file || !*desktop_file || count < 0) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_INVALID_ARGUMENT, "A count on the app's icon needs its desktop file and a count from 0 up");
        return FALSE;
    }
    // The session bus went away, and with it the connection.
    if (session->badge && g_dbus_connection_is_closed(session->badge->connection))
        g_clear_pointer(&session->badge, badge_free);
    if (!session->badge)
        session->badge = badge_new(desktop_file, error);
    Badge *badge = session->badge;
    if (!badge)
        return FALSE;

    if (!g_str_equal(badge->desktop_file, desktop_file)) {
        take_off(badge);
        g_free(badge->desktop_file);
        badge->desktop_file = g_strdup(desktop_file);
    }
    if (badge->count == count)
        return TRUE;
    badge->count = count;
    if (send_count(badge, error))
        return TRUE;
    g_clear_pointer(&session->badge, badge_free);
    return FALSE;
}

void badge_session_ended(Session *session) { g_clear_pointer(&session->badge, badge_free); }
