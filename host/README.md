# wpe-node-host

WPE-Node's host daemon: one WPE WebKit UI process that draws every running app's windows. Apps' main processes connect
over a Unix socket and speak the shared-host protocol in `packages/core/src/shared/protocol.ts`, one JSON object per
line. See [the design notes](../docs/design.md) for where it fits.

```sh
wpe-node-host                       # the daemon: listens on $XDG_RUNTIME_DIR/wpe-node/wpe.sock
wpe-node-host --socket path/to.sock # or anywhere else
wpe-node-host --stdio               # serves the one app that started it, over its standard input and output
wpe-node-host --stdio --once        # answers the first request it reads, then exits (an app's synchronous dialogs)
WPE_DISPLAY=wpe-display-headless wpe-node-host   # no screen: tests and servers
```

The daemon prints `listening <path>` once it accepts connections, and stops on SIGINT or SIGTERM, removing its socket.
With `--stdio` it is named after `WPE_NODE_APP_ID`, so the desktop sees the app's own id on its windows, speaks the plain
protocol (no `attach`, messages unwrapped) and ends when the app hangs up or quits.

## What it does

| Part                 | Handling                                                                                        |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| Sessions             | `attach`, `detach`, `quit`: an app's own WebKit network session and website data                |
| Windows              | Start hidden; show, hide, focus, maximise, minimise, restore, fullscreen, title, size, colour   |
| Window events        | Load, fail, title, URL, ready to show, close asked, closed, focus, size, state, crash           |
| The page             | The preload at document start; `ipcRenderer` invoke (with a reply) and send; `send` to the page |
| Navigation           | A page's own navigation and `window.open` go to the app, which allows or refuses                |
| URL schemes          | The app's own, answered by the app; another app's views are refused them                        |
| `execute_javascript` | Awaits a promise, runs statements; the value comes back as JSON, `undefined` as no result       |
| The desktop          | Screens; the desktop's dark setting (settings portal) and each app's theme; clipboard text      |
| Requests             | Open URLs and files, show in folder, trash, notify, file dialogs (portal), message boxes        |
| Docks                | The count on an app's icon, as `com.canonical.Unity.LauncherEntry` updates                      |
| Files                | A page's file input asks the app; downloads go to the app, which places or cancels them         |

The files: `server.c` (sockets, connections, sessions, dispatch), `window.c` (windows, the page, navigation,
JavaScript), `requests.c`, `schemes.c`, `files.c` (file inputs, downloads), `badge.c` (the count on an app's icon),
`desktop.c` (screens, theme) and `protocol.c` (building and reading messages).

## Safety

- The socket's folder is created by the daemon with mode 0700 and must belong to this user; the socket is 0600; each
  connection's peer credentials must be this user's.
- An app's id names its data folders (`$XDG_DATA_HOME/<id>`, `$XDG_CACHE_HOME/<id>`), so it must be one folder name: no
  slashes or control characters, not `.` or `..`.
- Lines are parsed with json-glib and read with GIO on GLib's main loop; nothing is parsed by hand.
- Connections, sessions and windows are reference counted: work still running when one closes (a script, a dialog, a
  scheme request) finds it closed, never freed. A session that ends refuses what it still has in flight.
- The tests run under AddressSanitizer and UndefinedBehaviorSanitizer (`nix build .#checks.<system>.host_sanitized`).

## Building

```sh
nix build .#host                         # builds and runs the protocol test
meson setup build && meson test -C build # with WPE WebKit 2.x, GLib and json-glib installed
```

The daemon depends on `wpe-webkit-2.0`, `wpe-platform-2.0`, libsoup 3, GLib, GIO and json-glib, never on Node.
