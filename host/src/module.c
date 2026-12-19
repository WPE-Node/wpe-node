/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The host module a desktop loads with --module (include/wpe-node-host/module.h): it gives windows with `shell`
// settings their toplevels and answers apps' shell requests. Without one, such windows are ordinary windows and shell
// requests are refused.

#include "daemon.h"

#include <gmodule.h>

static WpeNodeHostModule loaded;
static gboolean has_module;

static void send_matching(Session *session, gpointer data) {
    JsonNode *event = data;
    if (g_strcmp0(session->app ? session->app : g_get_prgname(), json_node_get_string(json_object_get_member(
                                                                     json_node_get_object(event), "app"))) != 0)
        return;
    JsonBuilder *builder = begin_message("shell_event");
    json_builder_set_member_name(builder, "event");
    json_builder_add_value(builder, json_node_copy(json_object_get_member(json_node_get_object(event), "event")));
    send_to_app(session, finish_message(builder));
}

static void host_send_event(const char *app_id, JsonNode *event) {
    if (!app_id || !event) {
        if (event)
            json_node_unref(event);
        return;
    }
    // Carried with its app through foreach_session, which hands on one pointer.
    g_autoptr(JsonBuilder) builder = json_builder_new();
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "app");
    json_builder_add_string_value(builder, app_id);
    json_builder_set_member_name(builder, "event");
    json_builder_add_value(builder, event);
    json_builder_end_object(builder);
    g_autoptr(JsonNode) carried = json_builder_get_root(builder);
    foreach_session(send_matching, carried);
}

static const WpeNodeHostApi host_api = {
    .api_version = WPE_NODE_HOST_MODULE_API_VERSION,
    .send_event = host_send_event,
};

gboolean module_load(const char *path, GError **error) {
    if (has_module) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_EXISTS, "Only one module can be loaded");
        return FALSE;
    }
    // Kept for the daemon's life: a module's code stays in use until the process ends.
    GModule *library = g_module_open(path, G_MODULE_BIND_LOCAL);
    if (!library) {
        g_set_error(error, G_IO_ERROR, G_IO_ERROR_FAILED, "Could not load the module %s: %s", path, g_module_error());
        return FALSE;
    }
    WpeNodeHostModuleInit init = NULL;
    if (!g_module_symbol(library, WPE_NODE_HOST_MODULE_INIT_SYMBOL, (gpointer *)&init) || !init) {
        g_set_error(error, G_IO_ERROR, G_IO_ERROR_FAILED, "%s is not a wpe-node-host module: it has no %s", path,
                    WPE_NODE_HOST_MODULE_INIT_SYMBOL);
        g_module_close(library);
        return FALSE;
    }
    WpeNodeHostModule module = {0};
    if (!init(&module, &host_api, error)) {
        g_prefix_error(error, "The module %s did not start: ", path);
        g_module_close(library);
        return FALSE;
    }
    // A module built for another version of the API would read and fill the structures wrongly.
    if (module.api_version != WPE_NODE_HOST_MODULE_API_VERSION) {
        g_set_error(error, G_IO_ERROR, G_IO_ERROR_NOT_SUPPORTED,
                    "The module %s was built for module API %u; this wpe-node-host %s has API %u", path,
                    module.api_version, WPE_NODE_HOST_VERSION, WPE_NODE_HOST_MODULE_API_VERSION);
        return FALSE;
    }
    g_module_make_resident(library);
    loaded = module;
    has_module = TRUE;
    g_debug("Loaded the module %s (%s)", module.name ? module.name : "unnamed", path);
    return TRUE;
}

WPEToplevel *module_create_toplevel(WPEDisplay *display, const char *app_id, JsonObject *shell, int width, int height) {
    if (!has_module || !loaded.create_toplevel || !shell)
        return NULL;
    return loaded.create_toplevel(&loaded, display, app_id, shell, width, height);
}

gboolean module_update_toplevel(WPEToplevel *toplevel, JsonObject *shell, int width, int height) {
    if (!has_module || !loaded.update_toplevel)
        return FALSE;
    return loaded.update_toplevel(&loaded, toplevel, shell, width, height);
}

void module_release_toplevel(WPEToplevel *toplevel) {
    if (has_module && loaded.release_toplevel)
        loaded.release_toplevel(&loaded, toplevel);
}

JsonNode *module_request(const char *app_id, JsonObject *request, GError **error) {
    if (!has_module || !loaded.request) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_NOT_SUPPORTED, "No shell module is loaded in this host");
        return NULL;
    }
    return loaded.request(&loaded, app_id, request, error);
}

void module_app_detached(const char *app_id) {
    if (has_module && loaded.app_detached)
        loaded.app_detached(&loaded, app_id);
}

gboolean module_loaded(void) { return has_module; }
