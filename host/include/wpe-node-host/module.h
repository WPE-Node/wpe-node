/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A wpe-node-host module: code a desktop loads into the shared daemon (`wpe-node-host --module <path>`) to give its own
// windows roles WPE-Node does not know, such as a desktop shell's panels, docks and lock screens.
//
// An app asks for such a window with BrowserWindow's `wpeNode.shell` option, any JSON the module understands, and
// changes it with `win.setWpeNodeShell(shell)`. It talks to the module with `wpeNode.shellRequest(request)`, and hears
// what the module sends with `wpeNode.on("shell-event", listener)`. WPE-Node passes all of these through unread.
//
// The module is a shared library exporting `wpe_node_host_module_init`, which fills in a WpeNodeHostModule. It runs on
// the daemon's main thread and GLib main loop, and may use the daemon's Wayland connection
// (wpe_display_wayland_get_wl_display) to bind protocols of its own. A toplevel it makes for a shell window is
// usually a WPEToplevelWayland with `external-role` set, whose surface the module gives a role: see WPE-Node's WPE
// patch (nix/patches/wpewebkit-wayland.patch).

#pragma once

#include <json-glib/json-glib.h>
#include <wpe/wpe-platform.h>

G_BEGIN_DECLS

#define WPE_NODE_HOST_MODULE_API_VERSION 1

typedef struct _WpeNodeHostModule WpeNodeHostModule;

// What the daemon offers a module.
typedef struct {
    guint api_version;
    // Sends event to every session of the app with this id, whose `wpeNode.on("shell-event")` listeners get it.
    // Takes event.
    void (*send_event)(const char *app_id, JsonNode *event);
} WpeNodeHostApi;

// What a module offers the daemon. Every callback may be NULL.
struct _WpeNodeHostModule {
    // WPE_NODE_HOST_MODULE_API_VERSION, as the module was built against.
    guint api_version;
    // For the daemon's log.
    const char *name;
    // The module's own state.
    gpointer data;

    // The toplevel for a window an app gave `shell` settings, at the window's size: a new toplevel the daemon owns,
    // or NULL to make it an ordinary window. Called each time the window is shown.
    WPEToplevel *(*create_toplevel)(WpeNodeHostModule *module, WPEDisplay *display, const char *app_id, JsonObject *shell,
                                    int width, int height);
    // Applies new `shell` settings, or a new size, to a toplevel create_toplevel made. FALSE has the daemon replace the
    // toplevel with a new one from create_toplevel, or an ordinary one when shell is NULL; the page stays.
    gboolean (*update_toplevel)(WpeNodeHostModule *module, WPEToplevel *toplevel, JsonObject *shell, int width, int height);
    // The daemon is about to drop a toplevel create_toplevel made (the window hides or closes): the module ends its
    // surface's role now, since WPE takes the page off the surface next, which some roles do not allow.
    void (*release_toplevel)(WpeNodeHostModule *module, WPEToplevel *toplevel);
    // Answers an app's `wpeNode.shellRequest(request)`: a result (taken; NULL for none), or NULL with error set.
    JsonNode *(*request)(WpeNodeHostModule *module, const char *app_id, JsonObject *request, GError **error);
    // An app's session ended, so whatever the module holds for it can go.
    void (*app_detached)(WpeNodeHostModule *module, const char *app_id);
};

// The function each module exports: it fills in module, keeps host to call later, and answers FALSE with error set
// when it cannot run, which stops the daemon.
#define WPE_NODE_HOST_MODULE_INIT_SYMBOL "wpe_node_host_module_init"
typedef gboolean (*WpeNodeHostModuleInit)(WpeNodeHostModule *module, const WpeNodeHostApi *host, GError **error);

G_END_DECLS
