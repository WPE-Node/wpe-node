/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

#pragma once

#include <gio/gio.h>
#include <glib-unix.h>
#include <json-glib/json-glib.h>
#include <wpe/webkit.h>

typedef struct _HostServer HostServer;

// Listens on the Unix socket at path, which must not belong to a running daemon. Each connection is checked to come
// from this user before anything is read from it.
HostServer *host_server_new(const char *path, GError **error);
void host_server_stop(HostServer *server);
void host_server_free(HostServer *server);
G_DEFINE_AUTOPTR_CLEANUP_FUNC(HostServer, host_server_free)

// Serves the app a host was started for over standard input and output, in the plain protocol, and quits loop when
// the app hangs up. The app's own session is ready at once, with its website data where WebKit keeps it for a
// program named after the app. With once set, it answers the first request it reads and quits, whether or not its
// standard input is still open: how an app asks for something synchronously, such as a file dialog Electron blocks on.
void host_serve_stdio(GMainLoop *loop, const char *app_id, const char *app_name, gboolean once);
