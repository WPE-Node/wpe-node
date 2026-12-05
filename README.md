# WPE-Node

A lightweight drop-in replacement for Electron on Linux. WPE-Node runs an Electron app's main process, preload and page
unchanged, on the system's WebKit and the system's Node instead of a bundled Chromium and Node. Apps ship without
Chromium, share one engine and draw through the GPU on devices Chromium cannot use, such as the PinePhone's Mali-400
with its OpenGL ES 2.0 driver. `wpe-node` stands where the `electron` binary would.

Today each window is drawn by a GJS host on WebKitGTK. WPE-Node is moving to one shared native host on WPE WebKit and
a platform driver that desktops implement: see [the design notes](docs/design.md).

```sh
wpe-node path/to/app            # runs the app whose package.json names its main, like `electron path/to/app`
wpe-node --bundle path/to/app   # bundles the app's preloads at build time
```

## How it works

| Part              | Electron                         | WPE-Node                                                                         |
| ----------------- | -------------------------------- | -------------------------------------------------------------------------------- |
| Main process      | Node inside Electron             | Node 24, with `import ... from "electron"` answered by WPE-Node's own module     |
| Windows           | Chromium                         | A GJS program in TypeScript drawing each window with GTK 3 and WebKitGTK 4.1     |
| Preload           | Runs before the page in Chromium | Bundled with `electron` swapped for WPE-Node's page side, injected at page start |
| IPC               | Chromium's IPC, structured clone | JSON lines between Node and the window host, keeping dates, maps, sets and bytes |
| `electron` binary | Electron                         | `wpe-node`, which also honours `ELECTRON_RUN_AS_NODE` for an app's own daemons   |

The window host draws pages on the CPU and composites them on the GPU by default, which measured fastest on the
PinePhone. `WPE_NODE_RENDERING` picks another mode:

| Mode               | Drawing | Compositing |
| ------------------ | ------- | ----------- |
| `hybrid` (default) | CPU     | GPU         |
| `gpu`              | GPU     | GPU         |
| `software`         | CPU     | CPU         |

Measured on a PinePhone, frames per second:

| Workload                            | `gpu` | `hybrid` | `software` |
| ----------------------------------- | ----- | -------- | ---------- |
| CSS transform and opacity animation | 56    | 55       | 19         |
| Text and sizes changing each frame  | 7     | 12       | 15         |
| Scrolling a long list               | 48    | 48       | 49         |
| 2D canvas                           | 11    | 10       | 16         |

## Compatibility

| Electron API                     | State                                                                                    |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| `app`                            | Paths, lifecycle, events, single instance lock, relaunch, locale                         |
| `BrowserWindow`                  | Windows, showing, state, bounds, title, background, events; position is the compositor's |
| `webContents`                    | Loading, `send`, `executeJavaScript`, window open handler, navigation events, dev tools  |
| `ipcMain`, `ipcRenderer`         | `handle`, `invoke`, `send`, `on`; no `sendSync`                                          |
| `contextBridge`                  | `exposeInMainWorld`; the preload runs in the page's own world                            |
| `dialog`                         | Open, save, message and error boxes; no synchronous versions                             |
| `shell`                          | `openExternal`, `openPath`, `showItemInFolder`, `trashItem`                              |
| `nativeTheme`                    | `themeSource` and `shouldUseDarkColors`, following the desktop's light or dark setting   |
| `screen`                         | Displays, work areas and scale factors                                                   |
| `Notification`                   | Through the desktop's notification service                                               |
| `clipboard`                      | Text; `readText` answers with the last text known to the app                             |
| `powerMonitor`                   | Present; idle time reads as 0                                                            |
| `Menu`, `Tray`, `globalShortcut` | Present and inert, since phone shells have no menu bar or tray                           |
| `session`                        | `fetch` with `setCertificateVerifyProc` deciding on servers no known authority signs     |
| `protocol`                       | `handle` and `registerSchemesAsPrivileged` serve the page the app's own URL schemes      |
| `autoUpdater`                    | Present and inert                                                                        |
| `safeStorage`                    | Not available                                                                            |
| Chromium-only web APIs           | Not available: File System Access, Web Serial, WebUSB, Web Bluetooth                     |

## One host for many apps

Run alone, each app starts a window host of its own. A desktop that runs many apps can start one
`SharedHost` and attach every app to it instead, so the GJS host and WebKit's network process run once:

```ts
import { SharedHost } from "wpe-node/host";
import { shared_backend, use_backend } from "wpe-node/runtime";

const shared = new SharedHost({ gjs: "gjs", environment: process.env });
use_backend(shared_backend(shared, (code) => process.exit(code)));
```

- Each app is a session of its own in the host: its windows, calls, URL schemes and theme choice stay apart, and two
  apps may use the same window ids.
- Each app gets its own WebKit context, with its website data where WebKit keeps it for the app run alone
  (`$XDG_DATA_HOME/<app id>` and `$XDG_CACHE_HOME/<app id>`), so an app keeps its storage whichever way it runs.
- An app that quits leaves the host to the others. Stopping the host closes every app's windows.
- The electron module cannot tell a shared host from one of its own: both speak the same protocol.

An app's main code can run in a worker of the process that owns the shared host. The process attaches the app with
`shared.connect(id, name)` and relays it over a `MessagePort` with `serve_port`; in the worker, `worker_backend(port)`
from `wpe-node/worker` links to the host through that port, and `run_app` from
`wpe-node/cli` starts the app as the `wpe-node` command does. Quitting such an app ends its worker
alone.

## Packaging with Nix

The flake's `packages.default` is `wpe-node` with GJS, GTK 3, WebKitGTK and GStreamer wired in, for `x86_64-linux` and
`aarch64-linux`. `lib.<system>.wrap_app { name; app; share; environment; path; }` turns a built Electron app folder into a launcher that
runs it on WPE-Node, with its preloads bundled at build time. `share` names a package whose desktop files and icons come
along, `environment` sets variables for the app and `path` puts tools on its PATH.
`packages.wpewebkit` is WPE WebKit 2.54 built lean for the coming host daemon (nixpkgs has no WPE WebKit): no GStreamer
media, no legacy libwpe API, with the WPE Platform's Wayland, DRM and headless backends.
Unless `SSL_CERT_DIR` is already set, the launcher sets it to `/etc/ssl/certs`, so Node trusts the system's certificate
authorities, including those a NixOS configuration adds.

## Handing an app to a platform's app runner

A platform that runs apps its own way (a desktop that runs trusted apps as worker threads, say) listens on
`$XDG_RUNTIME_DIR/wpe-node/launch.sock`. When something listens there, the `wpe-node` command hands the app to it instead
of running it, and stays until the app ends, so a desktop file, autostart or terminal still sees the app run and exit.
With nothing listening, as on an ordinary desktop, the command runs the app itself. The request is one JSON line,
`{ "v": 1, "target", "args", "cwd" }`; the runner answers `{ "started": id }` then `{ "ended": code }`, or
`{ "running": true }` when the app already runs there, or `{ "error": message }`.

## Settings

| Variable              | Effect                                                      |
| --------------------- | ----------------------------------------------------------- |
| `WPE_NODE_RENDERING`  | `hybrid`, `gpu` or `software`                               |
| `WPE_NODE_TIMING`     | `1` logs each step of startup and the page's own load times |
| `WPE_NODE_CONSOLE`    | `1` prints the page's console messages                      |
| `WPE_NODE_GJS`        | The `gjs` to run the window host with                       |
| `WPE_NODE_STANDALONE` | `1` runs the app itself even when an app runner listens     |

## Development

The repository is one npm workspace:

| Folder             | Package             | What it is                                                        |
| ------------------ | ------------------- | ----------------------------------------------------------------- |
| `packages/core`    | `wpe-node`          | The Electron module, the window host, the `wpe-node` command      |
| `packages/desktop` | `@wpe-node/desktop` | The platform driver for ordinary Linux desktops (not written yet) |

`npm run build`, `npm test`, `npm run coverage` and `npm run lint` run in every package. `packages/core/scripts/smoke.sh`
runs the sample app in `packages/core/tests/fixtures/sample_app` on a private Xvfb display with real GJS and WebKitGTK
from nixpkgs; its page has a strict Content-Security-Policy (no eval, no inline script).
`packages/core/scripts/smoke_shared.sh` runs two apps in one shared host the same way and checks that they stay apart.

## License

MIT. WPE-Node links the system's WebKit dynamically; WebKit keeps its own LGPL-2.1 and BSD licenses, so a package that
ships WebKit itself must carry those licenses and WebKit's source.
