/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// wpe-node-host: one WPE WebKit UI process for every running app.
//
// Apps' main processes connect over a Unix socket and speak the shared-host protocol of packages/core
// (src/shared/protocol.ts): one JSON object per line, `{ "attach": { "app", "name" } }` to start an app's session,
// `{ "app", "message" }` for that app's messages, `{ "detach": app }` to end it. Each app gets its own WebKit network
// session, so its cookies and storage stay its own. The daemon answers with `{ "app", "message" }` lines.
//
// With --stdio it serves one app instead, over its standard input and output in the plain protocol, the way an app run
// on its own starts a host of its own: the host is named after the app (WPE_NODE_APP_ID), which is the app id the
// desktop sees on its windows, and ends when the app hangs up.

#include "daemon.h"

#include <errno.h>
#include <signal.h>
#include <glib/gstdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

static char *socket_option = NULL;
static gboolean version_option = FALSE;
static gboolean stdio_option = FALSE;
static gboolean once_option = FALSE;
static char *module_option = NULL;

static GOptionEntry option_entries[] = {
    {"socket", 's', 0, G_OPTION_ARG_FILENAME, &socket_option, "Listen on PATH instead of $XDG_RUNTIME_DIR/wpe-node/wpe.sock", "PATH"},
    {"stdio", 0, 0, G_OPTION_ARG_NONE, &stdio_option, "Serve the one app that started this host, over standard input and output", NULL},
    {"once", 0, 0, G_OPTION_ARG_NONE, &once_option, "With --stdio, answer the first request and exit", NULL},
    {"module", 'm', 0, G_OPTION_ARG_FILENAME, &module_option, "Load the host module at PATH, which gives shell windows their roles", "PATH"},
    {"version", 0, 0, G_OPTION_ARG_NONE, &version_option, "Print the version and exit", NULL},
    G_OPTION_ENTRY_NULL,
};

// The folder holding the socket is created by the daemon itself with mode 0700, and must belong to this user: a
// connection can open windows and run JavaScript, so nobody else may reach it.
static gboolean prepare_socket_folder(const char *folder, GError **error) {
    if (g_mkdir_with_parents(folder, 0700) != 0) {
        g_set_error(error, G_IO_ERROR, g_io_error_from_errno(errno), "Could not create %s: %s", folder, g_strerror(errno));
        return FALSE;
    }
    struct stat info;
    if (g_lstat(folder, &info) != 0 || !S_ISDIR(info.st_mode) || info.st_uid != getuid()) {
        g_set_error(error, G_IO_ERROR, G_IO_ERROR_PERMISSION_DENIED, "%s is not a folder of this user", folder);
        return FALSE;
    }
    if ((info.st_mode & 0777) != 0700 && g_chmod(folder, 0700) != 0) {
        g_set_error(error, G_IO_ERROR, g_io_error_from_errno(errno), "Could not make %s private: %s", folder, g_strerror(errno));
        return FALSE;
    }
    return TRUE;
}

static char *default_socket_path(GError **error) {
    const char *runtime = g_getenv("XDG_RUNTIME_DIR");
    if (!runtime || !*runtime) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_NOT_FOUND, "XDG_RUNTIME_DIR is not set; pass --socket");
        return NULL;
    }
    return g_build_filename(runtime, "wpe-node", "wpe.sock", NULL);
}

static gboolean on_signal(gpointer loop) {
    g_main_loop_quit(loop);
    return G_SOURCE_REMOVE;
}

// Set when the display went away, so the host exits with an error.
static gboolean display_lost = FALSE;

// A host whose compositor went away cannot show anything again, so it ends, and with it its WebKit processes. WPE keeps
// reporting the hung-up connection on every turn of the main loop, so staying up would spin a whole core.
static void on_display_disconnected(WPEDisplay *display, GError *error, gpointer loop) {
    (void)display;
    if (display_lost)
        return;
    display_lost = TRUE;
    g_printerr("The display went away: %s\n", error ? error->message : "disconnected");
    g_main_loop_quit(loop);
}

static void watch_display(GMainLoop *loop) {
    g_signal_connect(wpe_display_get_default(), "disconnected", G_CALLBACK(on_display_disconnected), loop);
}

int main(int argc, char **argv) {
    g_autoptr(GError) error = NULL;
    g_autoptr(GOptionContext) context = g_option_context_new("- one WPE WebKit UI process for every WPE-Node app");
    g_option_context_add_main_entries(context, option_entries, NULL);
    if (!g_option_context_parse(context, &argc, &argv, &error)) {
        g_printerr("%s\n", error->message);
        return 2;
    }
    if (version_option) {
        g_print("wpe-node-host %s (WPE WebKit %u.%u.%u)\n", WPE_NODE_HOST_VERSION, webkit_get_major_version(),
                webkit_get_minor_version(), webkit_get_micro_version());
        return 0;
    }

    // WPE names every window after the program, once, so the name comes before anything WPE does.
    const char *app_id = g_getenv("WPE_NODE_APP_ID");
    const char *app_name = g_getenv("WPE_NODE_APP_NAME");
    if (stdio_option && app_id && *app_id)
        g_set_prgname(app_id);
    else
        g_set_prgname("wpe-node");
    g_set_application_name(stdio_option && app_name && *app_name ? app_name : "WPE-Node");

    // A module that cannot run stops the daemon, rather than leaving a desktop's shell with ordinary windows.
    if (module_option && !module_load(module_option, &error)) {
        g_printerr("%s\n", error->message);
        return 1;
    }

    if (stdio_option) {
        g_autoptr(GMainLoop) loop = g_main_loop_new(NULL, FALSE);
        desktop_start();
        watch_display(loop);
        host_serve_stdio(loop, g_get_prgname(), g_get_application_name(), once_option);
        g_unix_signal_add(SIGINT, on_signal, loop);
        g_unix_signal_add(SIGTERM, on_signal, loop);
        g_main_loop_run(loop);
        return display_lost ? 1 : 0;
    }

    g_autofree char *path = socket_option ? g_strdup(socket_option) : default_socket_path(&error);
    if (!path) {
        g_printerr("%s\n", error->message);
        return 2;
    }
    g_autofree char *folder = g_path_get_dirname(path);
    if (!prepare_socket_folder(folder, &error)) {
        g_printerr("%s\n", error->message);
        return 1;
    }

    g_autoptr(GMainLoop) loop = g_main_loop_new(NULL, FALSE);
    g_autoptr(HostServer) server = host_server_new(path, &error);
    if (!server) {
        g_printerr("Could not listen on %s: %s\n", path, error->message);
        return 1;
    }
    desktop_start();
    watch_display(loop);
    g_unix_signal_add(SIGINT, on_signal, loop);
    g_unix_signal_add(SIGTERM, on_signal, loop);

    // The line the parent waits for before connecting.
    g_print("listening %s\n", path);
    fflush(stdout);
    g_main_loop_run(loop);

    host_server_stop(server);
    g_free(socket_option);
    return display_lost ? 1 : 0;
}
