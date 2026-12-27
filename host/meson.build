# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

project('wpe-node-host', 'c',
  version: '0.1.0',
  license: 'MPL-2.0',
  meson_version: '>= 1.3',
  default_options: ['c_std=gnu17', 'warning_level=3', 'werror=true'])

# The daemon depends on WPE WebKit and GLib alone, never on Node, so a Node upgrade cannot break it.
dependencies = [
  dependency('wpe-webkit-2.0'),
  dependency('wpe-platform-2.0'),
  dependency('glib-2.0', version: '>= 2.76'),
  dependency('gio-2.0'),
  dependency('gio-unix-2.0'),
  dependency('json-glib-1.0'),
  dependency('gmodule-2.0'),
  dependency('libsoup-3.0'),
  # WPE Platform's public headers include xkbcommon's.
  dependency('xkbcommon'),
]

# A WPE carrying WPE-Node's patch (nix/patches) gives each app's windows its own app id in the shared daemon, and lets a
# host module give shell windows roles of its own. Without it the daemon still works, with one app id for all windows.
c_args = ['-DWPE_NODE_HOST_VERSION="@0@"'.format(meson.project_version()), '-DG_LOG_DOMAIN="wpe-node-host"']
# WPE's Wayland display, when built: windows' input regions are set on their Wayland surfaces.
wpe_wayland = dependency('wpe-platform-wayland-2.0', required: false)
wayland_client = dependency('wayland-client', required: false)
if wpe_wayland.found() and wayland_client.found()
  dependencies += [wpe_wayland, wayland_client]
  c_args += '-DHAVE_WPE_WAYLAND'
  if meson.get_compiler('c').has_function('wpe_toplevel_wayland_set_app_id', dependencies: dependencies)
    c_args += '-DHAVE_WPE_APP_ID'
  endif
endif

includes = include_directories('include')

host = executable('wpe-node-host',
  'src/main.c', 'src/server.c', 'src/protocol.c', 'src/window.c', 'src/requests.c', 'src/schemes.c', 'src/desktop.c',
  'src/module.c', 'src/tray.c', 'src/badge.c', 'src/power.c', 'src/files.c',
  c_args: c_args,
  include_directories: includes,
  dependencies: dependencies,
  # A module calls back into the daemon only through the WpeNodeHostApi it is handed, never through its symbols.
  install: true)

# What a host module builds against: the header, and a pkg-config file naming what it includes.
install_headers('include/wpe-node-host/module.h', subdir: 'wpe-node-host')
import('pkgconfig').generate(
  name: 'wpe-node-host-module',
  filebase: 'wpe-node-host-module',
  description: 'The API of wpe-node-host modules, which give a desktop shell its windows\' roles',
  version: meson.project_version(),
  requires: ['wpe-platform-2.0', 'json-glib-1.0'],
  variables: ['module_api_version=1'])

# A module for the tests: it records what it is asked and answers shell requests.
test_module = shared_module('wpe-node-test-module', 'tests/test_module.c',
  include_directories: includes,
  dependencies: dependencies)

node = find_program('node', required: false)
if node.found()
  # A desktop notification service for the test to talk to on its private session bus.
  fake_notifications = executable('fake-notifications', 'tests/fake_notifications.c', dependencies: [dependency('gio-2.0')])
  test('protocol', node, args: [files('tests/protocol_test.mjs'), host, test_module], timeout: 120, is_parallel: false,
    env: {'WPE_NODE_FAKE_NOTIFICATIONS': fake_notifications.full_path()}, depends: [fake_notifications])
endif
