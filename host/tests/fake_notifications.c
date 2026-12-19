/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A desktop notification service for the protocol test, on the session bus it is started on. It answers Notify and
// CloseNotification as org.freedesktop.Notifications does, and the test drives it through org.wpe_node.FakeNotifications:
// Last() gives the last notification's actions and hints as text, Invoke(id, key) sends ActionInvoked as a click would.

#include <gio/gio.h>
#include <stdio.h>

static const char xml[] =
    "<node>"
    "<interface name='org.freedesktop.Notifications'>"
    "<method name='Notify'><arg type='s' direction='in'/><arg type='u' direction='in'/><arg type='s' direction='in'/>"
    "<arg type='s' direction='in'/><arg type='s' direction='in'/><arg type='as' direction='in'/><arg type='a{sv}' direction='in'/>"
    "<arg type='i' direction='in'/><arg type='u' direction='out'/></method>"
    "<method name='CloseNotification'><arg type='u' direction='in'/></method>"
    "<signal name='ActionInvoked'><arg type='u'/><arg type='s'/></signal>"
    "<signal name='NotificationClosed'><arg type='u'/><arg type='u'/></signal>"
    "</interface>"
    "<interface name='org.wpe_node.FakeNotifications'>"
    "<method name='Last'><arg type='s' direction='out'/></method>"
    "<method name='Invoke'><arg type='u' direction='in'/><arg type='s' direction='in'/></method>"
    "</interface>"
    "</node>";

static guint32 next_id = 1;
static char *last;

static void on_call(GDBusConnection *bus, const char *sender, const char *path, const char *interface, const char *method, GVariant *parameters,
                    GDBusMethodInvocation *invocation, gpointer data) {
    (void)sender, (void)interface, (void)data;
    if (g_str_equal(method, "Notify")) {
        g_free(last);
        last = g_variant_print(parameters, FALSE);
        g_dbus_method_invocation_return_value(invocation, g_variant_new("(u)", next_id++));
    } else if (g_str_equal(method, "CloseNotification")) {
        guint32 id;
        g_variant_get(parameters, "(u)", &id);
        g_dbus_connection_emit_signal(bus, NULL, path, "org.freedesktop.Notifications", "NotificationClosed", g_variant_new("(uu)", id, 3), NULL);
        g_dbus_method_invocation_return_value(invocation, NULL);
    } else if (g_str_equal(method, "Last")) {
        g_dbus_method_invocation_return_value(invocation, g_variant_new("(s)", last ? last : ""));
    } else if (g_str_equal(method, "Invoke")) {
        guint32 id;
        const char *key;
        g_variant_get(parameters, "(u&s)", &id, &key);
        g_dbus_connection_emit_signal(bus, NULL, path, "org.freedesktop.Notifications", "ActionInvoked", g_variant_new("(us)", id, key), NULL);
        g_dbus_method_invocation_return_value(invocation, NULL);
    }
}

static const GDBusInterfaceVTable vtable = {.method_call = on_call};

static void on_bus(GDBusConnection *bus, const char *name, gpointer data) {
    (void)name, (void)data;
    GDBusNodeInfo *info = g_dbus_node_info_new_for_xml(xml, NULL);
    for (int index = 0; info->interfaces[index]; index++)
        g_dbus_connection_register_object(bus, "/org/freedesktop/Notifications", info->interfaces[index], &vtable, NULL, NULL, NULL);
}

static void on_name(GDBusConnection *bus, const char *name, gpointer data) {
    (void)bus, (void)data;
    // The line the test waits for.
    g_print("serving %s\n", name);
    fflush(stdout);
}

int main(void) {
    g_bus_own_name(G_BUS_TYPE_SESSION, "org.freedesktop.Notifications", G_BUS_NAME_OWNER_FLAGS_NONE, on_bus, on_name, NULL, NULL, NULL);
    g_main_loop_run(g_main_loop_new(NULL, FALSE));
    return 0;
}
