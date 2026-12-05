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
