project('wpe-node-host', 'c',
  version: '0.1.0',
  license: 'MIT',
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
  dependency('libsoup-3.0'),
  # WPE Platform's public headers include xkbcommon's.
  dependency('xkbcommon'),
]

host = executable('wpe-node-host',
  'src/main.c', 'src/server.c', 'src/protocol.c', 'src/window.c', 'src/requests.c', 'src/schemes.c', 'src/desktop.c',
  c_args: ['-DWPE_NODE_HOST_VERSION="@0@"'.format(meson.project_version()), '-DG_LOG_DOMAIN="wpe-node-host"'],
  dependencies: dependencies,
  install: true)

node = find_program('node', required: false)
if node.found()
  test('protocol', node, args: [files('tests/protocol_test.mjs'), host], timeout: 120, is_parallel: false)
endif
