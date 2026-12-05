# WPE-Node design

WPE-Node is a lightweight drop-in replacement for Electron on Linux. An Electron app's main process, preload and page
run unchanged; the main process on the system's own `node`, the pages on the system's WebKit. This document describes
where the project is going. The [README](../README.md) describes what runs today.

## Goals

- **Drop-in.** An existing Electron app runs without changes: `wpe-node` stands where the `electron` binary would, and
  `import ... from "electron"` is answered by WPE-Node's own module.
- **Light.** No bundled Chromium or Node. Every app shares the system's WebKit and Node, and one shared WebKit UI
  process serves every running app.
- **Runs where Chromium cannot.** Draws through OpenGL ES 2.0 GPUs and small devices that Chromium no longer supports.
- **Embeddable.** A desktop shell or device platform can host WPE-Node apps on its own terms by implementing one
  interface, the platform driver, instead of patching WPE-Node.

## Parts

WPE-Node is one repository with two packages and a native program:

| Part                       | Where              | Package             | What it does                                                      |
| -------------------------- | ------------------ | ------------------- | ----------------------------------------------------------------- |
| Core                       | `packages/core`    | `wpe-node`          | Electron compatibility, the app runner, the platform driver API   |
| WPE host daemon            | `host/`            | ships with the core | One native process that draws every app's windows with WPE WebKit |
| Desktop integration module | `packages/desktop` | `@wpe-node/desktop` | The platform driver for ordinary Linux desktops                   |

### Core

- **Electron compatibility.** The `electron` module for the main process (`app`, `BrowserWindow`, `webContents`,
  `ipcMain`, `dialog`, `shell`, `session`, `protocol`, ...) and the renderer side the daemon injects into each page
  (`ipcRenderer`, `contextBridge`, the preload). Apps keep working unchanged; APIs that make no sense off Chromium are
  present and inert, as listed in the README.
- **The app's main process** runs on the system's `node`, so every app shares one Node install and gets its security
  updates from the system.
- **The link to the host daemon**: JSON lines over a Unix socket, each message tagged with its app, keeping dates, maps,
  sets and bytes across the wire.
- **The platform driver API** (below).
- **The `wpe-node` command**, and the Nix package with `wrap_app` for packaging an app.

### WPE host daemon

One native process, written in C on WPE WebKit's WPEPlatform API (`WPEDisplay`, `WPEToplevel`, `WPEView`), is WebKit's
UI process for every running app. WebKit starts each page's web process and each app's network process from it.

- **Why one shared process:** the UI process and its libraries are loaded once instead of once per app, and a new app's
  first window does not pay for starting them.
- **Why C, not Node:** the daemon runs GLib's main loop and moves a DMA-BUF per frame; keeping that out of libuv and out
  of any app's process keeps frames steady and lets the daemon outlive any app. It depends only on `wpe-webkit-2.0`,
  `wpe-platform-2.0`, `libsoup-3.0`, `glib-2.0`, `gio-2.0` and `json-glib-1.0`, never on Node, so a Node upgrade cannot break it.
- **Keeping C safe:** the daemon parses what other processes send it, so it hand-rolls none of that. The protocol is read
  and written with json-glib's `JsonParser` and `JsonBuilder`; the socket is a GIO `GSocketService` read line by line
  with `g_data_input_stream_read_line_async`, on GLib's main loop with no manual polling; ownership uses `g_autoptr` and
  `g_autofree`; and the daemon's tests run under AddressSanitizer and UndefinedBehaviorSanitizer in CI.
- **Backends:** Wayland on desktops, DRM to draw straight to a screen with no compositor, and headless for tests and
  servers, chosen by `WPE_DISPLAY`. X11 is not planned; if wanted, it belongs in an out-of-tree WPEPlatform plugin.
- **Replaced** the first window host, a GJS program on GTK 3 and WebKitGTK 4.1, speaking the same protocol.
- **Two ways to run.** As the daemon on `wpe.sock`, for every app; or with `--stdio` for one app, started by that app
  when no daemon runs. Stock WPE names a process's windows once (the Wayland app id comes from the program name), so
  WPE-Node's WPE package carries a patch (`nix/patches/wpewebkit-wayland.patch`, to be offered upstream) giving
  each toplevel its own app id; with it, each app's windows in the daemon carry that app's id. Built against a WPE
  without it, the daemon still runs, and its windows all carry `wpe-node`.
- **Software compositors.** A compositor without linux-dmabuf (drawing with pixman, nested in a VM) cannot take the
  DMA-BUFs WebKit draws into, so stock WPE shows nothing there. The patch has the display report no DRM device then,
  and WebKit's web processes draw into shared memory instead.
- **Shell windows belong to the desktop.** Ordinary apps never need layer-shell surfaces or lock screens, so the core
  has none. The patch adds one generic hook instead, a toplevel with an `external-role`: WPE gives its surface no
  xdg_toplevel, the code that made it gives the surface a role and reports its configures, and WPE holds frames back
  until the role is configured. A desktop loads a **host module** into the daemon (`--module`), which makes the
  toplevels of windows an app gave `wpeNode.shell` settings, updates them in place, answers `wpeNode.shellRequest`
  and sends `shell-event`s; the module speaks its compositor's shell protocols itself, on WPE's Wayland connection.
  The core reads none of these settings, requests or events. The module API (`host/include/wpe-node-host/module.h`)
  carries a version the daemon checks at load.
- **What WPE does not have**, and what stands in: no title bars of its own (it asks the compositor, which GNOME refuses);
  no dialog widgets (file dialogs go through the desktop portal, message boxes are a small page of the host's own); no
  way to raise, unminimise or keep a minimum size for a toplevel (showing a hidden window gives it a fresh toplevel,
  which also gives a refused close a working close button again, since WPE asks a toplevel to close only once); no
  inspector window (`WEBKIT_INSPECTOR_HTTP_SERVER` serves one to a browser).

### Desktop integration module

Implements the platform driver for an ordinary Linux desktop: XDG desktop portals for file dialogs, opening files and
links and the like, notifications through the desktop's notification service, a StatusNotifierItem for `Tray`, the
desktop's light or dark setting for `nativeTheme`, and so on. An app run with `wpe-node` on a normal desktop uses it.

## Process model

```
 app A: node (main)  ─┐                         ┌─ web process (A's page)
 app B: node (main)  ─┼─ Unix socket ─ WPE host ┼─ web process (B's page)
 app C: node (main)  ─┘     daemon (C)          ├─ network process (A)
                                                ├─ network process (B)
                                                └─ network process (C)
```

- Each app's main code is its own `node` process by default: apps patch globals, load native addons and block their
  event loop, and a process keeps that from reaching other apps.
- Each app has its own WebKit network session, so its cookies, storage and cache stay its own. WebKit runs one network
  process per session, so each app keeps its own network process.
- The daemon starts with the first app and stays while any app runs.

## Platform driver API

The core never talks to the desktop directly. Everything outside the page goes through one TypeScript interface that the
platform implements. Each call either answers or rejects as unsupported, and the core falls back the way it does for
inert APIs today.

| Group           | Calls                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| Surfaces        | Create, show, hide and close a window's toplevel; title, size, state, focus; a role hint (normal, panel, overlay) |
| Dialogs         | Open, save, message box                                                                                           |
| Shell           | Open a URL, open a path, show an item in its folder, move to trash                                                |
| Notifications   | Show, close, actions                                                                                              |
| Status item     | Rows, menu, activation (`Tray`)                                                                                   |
| Clipboard       | Read and write text                                                                                               |
| Theme           | Dark or light, accent colour                                                                                      |
| Displays        | Screens, work areas, scale factors                                                                                |
| Lifecycle       | Single instance, start at login, start and stop an app's background service, idle time, power events              |
| Launch hand-off | Accept "run this app" requests from the `wpe-node` command while the daemon runs                                  |
| App runner      | Start and stop an app's main code                                                                                 |

There are two layers of "platform": pixels and input belong to the daemon's WPEPlatform display (the built-in Wayland,
DRM or headless backend, or one a platform supplies); everything above belongs to the platform driver.

- The core ships no driver of its own; the desktop integration module ships the one for ordinary desktops.
- A desktop shell built on WPE-Node implements the driver itself and does not use the desktop module. It can answer
  dialogs, notifications and the status item in its own shell, give windows roles, and supervise apps' background
  services.
- **The app runner** decides how an app's main code runs. The default gives each app its own `node` process. A platform
  that trusts its apps may run them as worker threads in one process instead, saving a Node process per app; the core
  keeps the pieces that make the Electron module work inside a worker, but never chooses workers itself.

## Sockets

Two sockets, with different owners, both in `$XDG_RUNTIME_DIR/wpe-node/`:

| Socket        | Listener                               | Who connects            | What for                                     |
| ------------- | -------------------------------------- | ----------------------- | -------------------------------------------- |
| `wpe.sock`    | The WPE host daemon                    | Each app's main process | Windows: attach, open, load, run JavaScript  |
| `launch.sock` | A platform's app runner, if it has one | The `wpe-node` command  | Launches: run this app, report its exit code |

The daemon only draws; it never starts or stops apps, so it needs no process management and no Node. Starting apps is
the app runner's job. With the default runner nobody listens on `launch.sock`: the `wpe-node` command is already a
`node` process, so it becomes the app and attaches to `wpe.sock`, starting the daemon if none runs.

## Launch hand-off

When a platform's app runner listens on `launch.sock`, the `wpe-node` command hands the app to it instead of running
it: it sends `{ v: 1, target, args, cwd }` and reports the replies (`started`, `ended`, `running`, `error`), standing
for the app until it ends. `WPE_NODE_STANDALONE=1` skips the hand-off and runs the app itself.

## Security

- The daemon creates `$XDG_RUNTIME_DIR/wpe-node/` itself with mode 0700, not trusting the parent folder, and checks each
  connection's `SO_PEERCRED` user against its own, refusing others: a connection can open windows and run JavaScript.
- Every app registers with a stable app id, and the daemon gives it a network session with stable folders
  (`$XDG_DATA_HOME/<app id>` and `$XDG_CACHE_HOME/<app id>`, where an app's website data is kept today), never a shared
  or throwaway session. A later move to a `wpe-node/apps/<app id>` layout migrates once, on first start.
- The preload and the `contextBridge` and `ipcRenderer` bridge are injected as user scripts at document start, in all
  frames, before any page script, on every navigation. With `contextIsolation: true` the preload runs in its own script
  world, as Electron's isolated world does. Messages come back through a `wpeNode` script message handler to the daemon,
  then the socket, then `ipcMain`.

## Licensing

WPE-Node's own code is MIT. WebKit keeps its LGPL-2.1 and BSD licenses; WPE-Node links the system's WebKit dynamically,
which those licenses allow from code under any license. A package that ships WebKit itself (the Nix WPE WebKit package,
an armv7 build) carries WebKit's licenses and its source, as Linux distributions do.

## Roadmap

1. Package WPE WebKit 2.54 for Nix (lean: no GStreamer, no legacy libwpe API), and add the launch hand-off.
2. Define the platform driver API in the core and move today's desktop calls behind it; the desktop module implements it,
   first with what the host daemon does today, then with portals and StatusNotifierItem.
3. Build the WPE host daemon: a spike that shows a page headless and over Wayland, then port the GJS host's behaviour to
   it, speaking the existing protocol, and retire the GJS host. (Done.)
4. Publish `wpe-node`, then `@wpe-node/desktop` (the desktop module depends on the core, so the core goes first).
5. Later: armv7 builds for small devices; an optional Chromium sidecar for Chromium-only web APIs (WebUSB, Web Serial,
   File System Access, Web Bluetooth) for the apps that need them.

## History

WPE-Node began as X-WebView, which ran X-Tech Laboratories' apps on Linux phones through a GJS window host on
WebKitGTK. It became its own project so that any Electron app can use it.
