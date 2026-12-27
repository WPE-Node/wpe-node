# WPE-Node

A lightweight drop-in replacement for Electron on Linux. WPE-Node runs an Electron app's main process, preload and page
unchanged, on the system's WebKit and the system's Node instead of a bundled Chromium and Node. Apps ship without
Chromium, share one engine and draw through the GPU on devices Chromium cannot use, such as the PinePhone's Mali-400
with its OpenGL ES 2.0 driver. `wpe-node` stands where the `electron` binary would.

Windows are drawn by `wpe-node-host`, a small native program on WPE WebKit. An app run on its own starts one for
itself; a desktop can run one for every app. Next comes a platform driver that desktops implement: see
[the design notes](docs/design.md).

```sh
wpe-node path/to/app            # runs the app whose package.json names its main, like `electron path/to/app`
wpe-node --bundle path/to/app   # bundles the app's preloads at build time
```

`--bundle` writes each preload's bundle beside it (`preload.js.wpe-node.js`), and `--bundle-into <folder>` writes them
to a folder of their own, named by content. Either takes app folders or preload files; a file is bundled as given. In
an app folder the preloads are, in this order of preference:

1. the scripts its `package.json` lists, as `"wpe-node": { "preloads": ["dist/preload.js"] }`;
2. otherwise the scripts in electron-vite's `out/preload`;
3. otherwise the scripts below the folder, outside `node_modules` and dot folders, whose name says preload, such as
   `preload.js`, `preload.mjs` or `main_window.preload.cjs`.

The app's `main` is never taken for a preload. A preload that is not found is bundled when its window first opens
instead. Each preload is bundled on its own: one that fails is reported on stderr with its error, the rest are still
bundled, and the command then exits with 1 so a build notices.

## How it works

| Part              | Electron                         | WPE-Node                                                                         |
| ----------------- | -------------------------------- | -------------------------------------------------------------------------------- |
| Main process      | Node inside Electron             | Node 24, with `import ... from "electron"` answered by WPE-Node's own module     |
| Windows           | Chromium                         | `wpe-node-host`, a C program drawing each window with WPE WebKit 2.54            |
| Preload           | Runs before the page in Chromium | Bundled with `electron` swapped for WPE-Node's page side, injected at page start |
| IPC               | Chromium's IPC, structured clone | JSON lines between Node and the window host, keeping dates, maps, sets and bytes |
| `electron` binary | Electron                         | `wpe-node`, which also honours `ELECTRON_RUN_AS_NODE` for an app's own daemons   |

Windows are Wayland windows (WPE's DRM and headless displays work too, chosen with `WPE_DISPLAY`); X11 is not
supported. WPE paints no title bars of its own and asks the compositor for them, which KDE, labwc, river, phoc and most
wlroots compositors give; GNOME does not.

The window host draws pages on the CPU and composites them on the GPU by default, which measured fastest on the
PinePhone. `WPE_NODE_RENDERING` picks another mode:

| Mode               | Drawing | Compositing |
| ------------------ | ------- | ----------- |
| `hybrid` (default) | CPU     | GPU         |
| `gpu`              | GPU     | GPU         |
| `software`         | CPU     | CPU         |

Measured on a PinePhone with the earlier WebKitGTK host, frames per second:

| Workload                            | `gpu` | `hybrid` | `software` |
| ----------------------------------- | ----- | -------- | ---------- |
| CSS transform and opacity animation | 56    | 55       | 19         |
| Text and sizes changing each frame  | 7     | 12       | 15         |
| Scrolling a long list               | 48    | 48       | 49         |
| 2D canvas                           | 11    | 10       | 16         |

## Compatibility

| Electron API             | State                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `app`                    | Paths, lifecycle, events, single instance lock, relaunch, locale, `setBadgeCount` on docks that read the LauncherEntry signal         |
| `BrowserWindow`          | Windows, showing, state, size, title, background, transparency, shape, click-through, events; position is the compositor's            |
| `webContents`            | Loading, `send`, `executeJavaScript`, window open handler, navigation events, `downloadURL`; file inputs open the app's open dialog   |
| `ipcMain`, `ipcRenderer` | `handle`, `invoke`, `send`, `on`; no `sendSync`                                                                                       |
| `contextBridge`          | `exposeInMainWorld`; the preload runs in the page's own world                                                                         |
| `dialog`                 | Open and save through the desktop portal; message and error boxes; the synchronous ones block as Electron's do                        |
| `shell`                  | `openExternal`, `openPath`, `showItemInFolder`, `trashItem`                                                                           |
| `nativeTheme`            | `themeSource` and `shouldUseDarkColors`, following the desktop's light or dark setting                                                |
| `screen`                 | Displays, work areas and scale factors                                                                                                |
| `Notification`           | Through the desktop's notification service                                                                                            |
| `clipboard`              | Text; `readText` answers with the last text known to the app                                                                          |
| `nativeImage`            | PNG and JPEG: read, resize, crop, and write as PNG, JPEG, bitmap or data URL                                                          |
| `powerMonitor`           | Suspend, resume, lock and power events from logind and UPower; idle time and state from logind                                        |
| `Tray`                   | A StatusNotifierItem with its menu, where the desktop shows them                                                                      |
| `Menu`, `globalShortcut` | Present and inert; menus show only as a tray item's                                                                                   |
| `session`                | `fetch` with `setCertificateVerifyProc` deciding on servers no known authority signs; `will-download` and `DownloadItem` (no pausing) |
| `net`                    | `fetch` (web, `file:` and the app's own schemes), `request`, `isOnline`, `resolveHost`                                                |
| `protocol`               | `handle` and `registerSchemesAsPrivileged` serve the page the app's own URL schemes                                                   |
| `autoUpdater`            | Present and inert                                                                                                                     |
| `safeStorage`            | Not available                                                                                                                         |
| Chromium-only web APIs   | Not available: File System Access, Web Serial, WebUSB, Web Bluetooth                                                                  |

## One host for many apps

Run alone, each app starts a window host of its own (`wpe-node-host --stdio`), named after the app so its windows carry
the app's id. When `wpe-node-host` already runs as a daemon on `$XDG_RUNTIME_DIR/wpe-node/wpe.sock`, every app joins it
instead, so the host's UI process runs once (see [docs/benchmarks.md](docs/benchmarks.md) for what that saves). A socket left behind by a daemon that is gone is passed over. In the
daemon each app's windows carry that app's id, with the flake's WPE package; a stock WPE names every window in a
process once, so there they all carry `wpe-node`.

## Shell windows

A desktop shell written as WPE-Node apps needs windows ordinary apps never ask for: panels, docks and backgrounds
(wlr-layer-shell surfaces), lock screens (ext-session-lock) and the like. WPE-Node leaves these to the desktop: it loads
a **host module** into the daemon (`wpe-node-host --module <path>`, or `module` in `SharedHost`'s options), which gives
such windows their roles. WPE-Node passes the module's settings, requests and events on without reading them:

```ts
import { BrowserWindow, wpeNode } from "electron";

const bar = new BrowserWindow({ height: 32, wpeNode: { shell: { role: "layer", layer: "top", anchor: ["top", "left", "right"] } } });
bar.setWpeNodeShell({ role: "layer", layer: "top", anchor: ["top", "left", "right"], exclusive_zone: 32 });

wpeNode.on("shell-event", (event) => console.log(event));
await wpeNode.shellRequest({ lock: true });
```

Without a module that takes them, shell windows are ordinary windows and shell requests are refused. A module is a
shared library built against the host's module SDK, `host/include/wpe-node-host/module.h` and the
`wpe-node-host-module` pkg-config file (the flake's `.#host.dev`); the daemon refuses one built for another version of
the module API. A module usually makes a WPE toplevel with `external-role`, whose Wayland surface it gives a role of its
own, which the flake's WPE package allows.

Electron's `transparent: true` (or a `backgroundColor` with alpha), `setShape` and `setIgnoreMouseEvents` give any
window a see-through background and limit which part of it takes the pointer, for floating docks, popups and overlays.

A desktop that runs many apps in one process can also start a `SharedHost` of its own and attach every app to it:

```ts
import { SharedHost } from "wpe-node/host";
import { shared_backend, use_backend } from "wpe-node/runtime";

const shared = new SharedHost({ host: "wpe-node-host", environment: process.env });
use_backend(shared_backend(shared, (code) => process.exit(code)));
```

- Each app is a session of its own in the host: its windows, calls, URL schemes and theme choice stay apart, and two
  apps may use the same window ids.
- Each app gets its own WebKit network session, with its website data where WebKit keeps it for the app run alone
  (`$XDG_DATA_HOME/<app id>` and `$XDG_CACHE_HOME/<app id>`), so an app keeps its storage whichever way it runs.
- An app that quits leaves the host to the others. Stopping the host closes every app's windows.
- The electron module cannot tell a shared host from one of its own: both speak the same protocol.
- An app runner can follow its apps through `SharedHost`'s events: `app-attached` (id, name), `app-detached` (id) and
  `exit` (code, signal) when the host is gone.

An app's main code can run in a worker of the process that owns the shared host. The process attaches the app with
`shared.connect(id, name)` and relays it over a `MessagePort` with `serve_port`; in the worker, `worker_backend(port)`
from `wpe-node/worker` links to the host through that port, and `run_app` from
`wpe-node/cli` starts the app as the `wpe-node` command does. `run_app(args, { cwd })` gives it the folder it was
launched from (a hand-off's `cwd`): in a worker, `process.cwd()`, `path.resolve` and second-instance's
`workingDirectory` follow it, though a relative path passed to `fs` straight still reaches the process's own.
Quitting such an app ends its worker alone.

## Packaging with Nix

The flake's `packages.default` is `wpe-node` with `wpe-node-host` wired in, for `x86_64-linux` and `aarch64-linux`. `lib.<system>.wrap_app { name; app; share; environment; path; }` turns a built Electron app folder into a launcher that
runs it on WPE-Node, with its preloads bundled at build time. `share` names a package whose desktop files and icons come
along, `environment` sets variables for the app and `path` puts tools on its PATH.
`packages.host` is `wpe-node-host` alone. `packages.wpewebkit` is the WPE WebKit 2.54 it runs on, built lean (nixpkgs
has no WPE WebKit): media through a lean GStreamer (`<video>`, `<audio>`, Media Source Extensions, Web Audio; no
camera, recording, WebRTC or encrypted media), no legacy libwpe API, with the WPE Platform's Wayland, DRM and headless
backends. The flake offers the project's signed binary cache for it, since it takes hours to build.
Unless `SSL_CERT_DIR` is already set, the launcher sets it to `/etc/ssl/certs`, so Node trusts the system's certificate
authorities, including those a NixOS configuration adds.

For 32-bit Arm (`armv7l`, such as older boards and Google Glass), `packages.<system>.wpe-node-armv7l`,
`host-armv7l` and `wpewebkit-armv7l` are cross-built from `<system>`. CI builds the `aarch64-linux` ones and publishes
them, with their whole dependency tree (no public cache has armv7l packages), to a second cache, also in the flake's
settings. A machine of any system can use them by naming the `aarch64-linux` attributes: Nix substitutes them rather
than building them there. The armv7l `wpe-node` carries one Node (with its npm and corepack). It draws through the
device's own GL driver, so a device whose driver Mesa lacks needs that driver to import DMA-BUFs and give EGL fences.

## Platform driver

What an app asks of the desktop beyond its windows (dialogs, the shell, notifications, the tray, the count on its icon,
starting at login, idle time and power events) goes to the desktop's **platform driver**. On an ordinary Linux desktop
the core's own driver answers: portals, the notification service, a StatusNotifierItem for `Tray`, LauncherEntry signals
for `app.setBadgeCount`, logind and UPower for `powerMonitor`, and an XDG autostart entry for
`app.setLoginItemSettings`. A desktop shell that answers some of these itself installs a driver with just those parts
before its apps start:

```ts
import { use_driver } from "wpe-node/runtime";

use_driver({
  notifications: { show: (spec, events) => panel.notify(spec, events), close: (id) => panel.dismiss(id) },
  tray: { create: (spec, events) => panel.add_row(spec, events), update: (spec) => panel.update_row(spec), destroy: (id) => panel.remove_row(id) },
});
```

`app.setBadgeCount` names the app by its desktop file: `desktopName` in its `package.json`, or `app.setDesktopName`, or
else, as in Electron, its `productName` or `name` in lower case with hyphens (`My App` has `my-app.desktop`). Docks show
the count only where that file is installed.

Every part is optional; [docs/design.md](docs/design.md#platform-driver-api) lists them.

## Handing an app to a platform's app runner

A platform that runs apps its own way (a desktop that runs trusted apps as worker threads, say) listens on
`$XDG_RUNTIME_DIR/wpe-node/launch.sock`. When something listens there, the `wpe-node` command hands the app to it instead
of running it, and stays until the app ends, so a desktop file, autostart or terminal still sees the app run and exit.
With nothing listening, as on an ordinary desktop, the command runs the app itself. The request is one JSON line,
`{ "v": 1, "target", "args", "cwd", "env" }`, where `env` is the launcher's environment as `{ name: value }`, for the
runner to start the app from (keeping its own values where it must, such as the display's), and the runner answers
with JSON lines:

| Reply                                 | Meaning                                                                            |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `{ "started": id }`, then `{ "ended": code }` | The runner runs the app; the command exits with its code when it ends       |
| `{ "running": true }`                 | The app already runs there; the command runs it here, and its single-instance lock passes the launch on |
| `{ "standalone": true }`              | The runner leaves the app to run itself (one it does not run in its own process); the command runs it here |
| `{ "error": message }`                | The runner refused the app; the command fails with the message                     |

Closing the connection before `started` also leaves the app to run itself.

## Settings

| Variable               | Effect                                                                 |
| ---------------------- | ---------------------------------------------------------------------- |
| `WPE_NODE_RENDERING`   | `hybrid`, `gpu` or `software`                                          |
| `WPE_NODE_TIMING`      | `1` logs each step of startup and the page's own load times            |
| `WPE_NODE_COMPILE_CACHE` | `0` turns off the cache of compiled app modules, kept in `$XDG_CACHE_HOME/wpe-node/compile-cache` (or `NODE_COMPILE_CACHE`) so later starts skip compiling |
| `WPE_NODE_CONSOLE`     | `1` prints the page's console messages                                 |
| `WPE_NODE_HOST`        | The `wpe-node-host` to start for an app run on its own                 |
| `WPE_NODE_HOST_SOCKET` | The host daemon's socket to join; empty never joins one                |
| `WPE_NODE_STANDALONE`  | `1` runs the app itself even when an app runner listens                |
| `WPE_DISPLAY`          | WPE's display: `wpe-display-wayland`, `wpe-display-drm` or `-headless` |

## Development

The repository is one npm workspace:

| Folder          | Package    | What it is                                                                             |
| --------------- | ---------- | -------------------------------------------------------------------------------------- |
| `packages/core` | `wpe-node` | The Electron module, its driver for ordinary desktops, and the `wpe-node` command      |

`host/` is `wpe-node-host`, built with Meson; its protocol test drives the real program on WPE's headless display.

`npm run build`, `npm test`, `npm run coverage` and `npm run lint` run in every package. `packages/core/scripts/smoke.sh`
runs the sample app in `packages/core/tests/fixtures/sample_app` on WPE's headless display with the flake's
`wpe-node-host`; its page has a strict Content-Security-Policy (no eval, no inline script).
`packages/core/scripts/smoke_shared.sh` runs two apps in one shared host the same way and checks that they stay apart,
and `smoke_daemon.sh` runs the sample app through a running host daemon.
To check several windows by eye, run a nested labwc (`WLR_BACKENDS=x11`) with grim and wtype: cage shows only its newest
window and leaves the others black.

## Releasing

`wpe-node` is published to npm by `.github/workflows/release.yml` when a tag naming the core package's version (such as
`v0.2.0`) is pushed: it builds, tests and publishes with provenance. npm trusts that workflow as the package's publisher,
so the repository holds no npm token.

## License

[MPL-2.0](LICENSE). Any app may run on WPE-Node and keep its own license. Whoever changes a file of WPE-Node itself and
distributes the result shares that file's source under the same license. What was published before 2026-12-19 was
under the MIT license, and that grant stands for those versions.

WPE-Node links the system's WebKit dynamically; WebKit keeps its own LGPL-2.1 and BSD licenses, so a package that ships
WebKit itself must carry those licenses and WebKit's source. The patches in `nix/patches/` change WebKit and are under
WebKit's licenses.
