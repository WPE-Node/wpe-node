/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A host module for the protocol test. A window whose shell settings say `{ "kind": "test" }` gets a toplevel from
// here; `{ "in_place": true }` in later settings is taken in place. A shell request is answered with what the module
// saw, and `{ "emit": value }` sends value back to the app as a shell event.

#include <gmodule.h>
#include <wpe-node-host/module.h>

typedef struct {
    const WpeNodeHostApi *host;
    int created;
    int updated;
    int detached;
} TestModule;

static WPEToplevel *create_toplevel(WpeNodeHostModule *module, WPEDisplay *display, const char *app_id, JsonObject *shell,
                                    int width, int height) {
    (void)app_id;
    TestModule *test = module->data;
    if (g_strcmp0(json_object_get_string_member_with_default(shell, "kind", ""), "test") != 0)
        return NULL;
    test->created++;
    WPEToplevel *toplevel = wpe_display_create_toplevel(display, 1);
    if (toplevel)
        wpe_toplevel_resize(toplevel, width, height);
    return toplevel;
}

static gboolean update_toplevel(WpeNodeHostModule *module, WPEToplevel *toplevel, JsonObject *shell, int width, int height) {
    TestModule *test = module->data;
    if (!shell || !json_object_get_boolean_member_with_default(shell, "in_place", FALSE))
        return FALSE;
    test->updated++;
    wpe_toplevel_resize(toplevel, width, height);
    return TRUE;
}

static JsonNode *request(WpeNodeHostModule *module, const char *app_id, JsonObject *request, GError **error) {
    TestModule *test = module->data;
    if (json_object_has_member(request, "fail")) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_FAILED, "asked to fail");
        return NULL;
    }
    if (json_object_has_member(request, "emit"))
        test->host->send_event(app_id, json_node_copy(json_object_get_member(request, "emit")));

    g_autoptr(JsonBuilder) builder = json_builder_new();
    json_builder_begin_object(builder);
    json_builder_set_member_name(builder, "app");
    json_builder_add_string_value(builder, app_id);
    json_builder_set_member_name(builder, "created");
    json_builder_add_int_value(builder, test->created);
    json_builder_set_member_name(builder, "updated");
    json_builder_add_int_value(builder, test->updated);
    json_builder_set_member_name(builder, "detached");
    json_builder_add_int_value(builder, test->detached);
    json_builder_end_object(builder);
    return json_builder_get_root(builder);
}

static void app_detached(WpeNodeHostModule *module, const char *app_id) {
    (void)app_id;
    TestModule *test = module->data;
    test->detached++;
}

G_MODULE_EXPORT gboolean wpe_node_host_module_init(WpeNodeHostModule *module, const WpeNodeHostApi *host, GError **error) {
    if (g_getenv("WPE_NODE_TEST_MODULE_FAIL")) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_FAILED, "told to fail");
        return FALSE;
    }
    TestModule *test = g_new0(TestModule, 1);
    test->host = host;
    module->api_version = g_getenv("WPE_NODE_TEST_MODULE_OLD_API") ? 0 : WPE_NODE_HOST_MODULE_API_VERSION;
    module->name = "test";
    module->data = test;
    module->create_toplevel = create_toplevel;
    module->update_toplevel = update_toplevel;
    module->request = request;
    module->app_detached = app_detached;
    return TRUE;
}
