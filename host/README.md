# wpe-node-host

WPE-Node's host daemon: one WPE WebKit UI process that draws every running app's windows. Apps' main processes connect
over a Unix socket and speak the shared-host protocol in `packages/core/src/shared/protocol.ts`, one JSON object per
line. See [the design notes](../docs/design.md) for where it fits.

```sh
wpe-node-host                       # listens on $XDG_RUNTIME_DIR/wpe-node/wpe.sock
wpe-node-host --socket path/to.sock # or anywhere else
WPE_DISPLAY=wpe-display-headless wpe-node-host   # no screen: tests and servers
```

It prints `listening <path>` once it accepts connections, and stops on SIGINT or SIGTERM, removing its socket.

## What it does so far

This is the first cut (the design's roadmap step 3, the spike):

| Message                                   | Handling                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `attach`, `detach`, `quit`                | An app's session, with its own WebKit network session and website data   |
| `create_window`                           | A web view in its own toplevel, titled and sized from the settings       |
| `load_url`, `reload`, `set_title`, `close`, `destroy` | As named                                                      |
| `execute_javascript`                      | The value comes back as JSON; `undefined` as no result; throws as errors |
| Events                                    | `did_finish_load`, `did_fail_load`, `title`, `url`, `closed`, `render_process_gone` |

Not yet: preloads and the page's `ipcRenderer` and `contextBridge`, URL schemes, navigation decisions, the other window
commands, displays and theme, dialogs. Those arrive with the port of the GJS window host.

## Safety

- The socket's folder is created by the daemon with mode 0700 and must belong to this user; the socket is 0600; each
  connection's peer credentials must be this user's.
- An app's id names its data folders (`$XDG_DATA_HOME/<id>`, `$XDG_CACHE_HOME/<id>`), so only plain names are accepted.
- Lines are parsed with json-glib and read with GIO on GLib's main loop; nothing is parsed by hand.
- Connections and windows are reference counted: work still running when one closes finds it closed, never freed.
- The tests run under AddressSanitizer and UndefinedBehaviorSanitizer (`nix build .#checks.<system>.host_sanitized`).

## Building

```sh
nix build .#host                         # builds and runs the protocol test
meson setup build && meson test -C build # with WPE WebKit 2.x, GLib and json-glib installed
```

The daemon depends on `wpe-webkit-2.0`, `wpe-platform-2.0`, GLib, GIO and json-glib, never on Node.
