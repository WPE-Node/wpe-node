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

WPE-Node is one repository with a package and a native program:

| Part            | Where           | Package             | What it does                                                                     |
| --------------- | --------------- | ------------------- | -------------------------------------------------------------------------------- |
| Core            | `packages/core` | `wpe-node`          | Electron compatibility, the app runner, the platform driver API and its driver for ordinary desktops |
| WPE host daemon | `host/`         | ships with the core | One native process that draws every app's windows with WPE WebKit, and reaches the desktop's services |

### Core

- **Electron compatibility.** The `electron` module for the main process (`app`, `BrowserWindow`, `webContents`,
  `ipcMain`, `dialog`, `shell`, `session`, `protocol`, ...) and the renderer side the daemon injects into each page
  (`ipcRenderer`, `contextBridge`, the preload). Apps keep working unchanged; APIs that make no sense off Chromium are
  present and inert, as listed in the README.
- **What runs in the app's own process**: `nativeImage` reads and writes PNG (with Node's zlib) and JPEG (jpeg-js) and
  resizes in plain JavaScript, so no native image library is needed; `net` is Node's `fetch` and `http`, taking `file:`
  URLs and the app's own schemes as Electron's does.
- **Synchronous calls.** Electron's synchronous dialogs block the main process. The core cannot answer them over its
  link to the daemon while blocked, so it starts a host for the one request (`wpe-node-host --stdio --once`) and waits
  for it with `spawnSync`; the dialog has no parent window. A desktop's driver can answer them itself (`open_sync`,
  `save_sync`, `message_box_sync`); one that does not makes them throw.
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
  servers, chosen by `WPE_DISPLAY`. When the display goes away (its compositor exits), the daemon exits with an error rather than
  waiting: it cannot show anything again, and WPE would report the lost connection on every turn of its loop. X11 is not planned; if wanted, it belongs in an out-of-tree WPEPlatform plugin.
- **Replaced** the first window host, a GJS program on GTK 3 and WebKitGTK 4.1, speaking the same protocol.
- **Two ways to run.** As the daemon on `wpe.sock`, for every app; or with `--stdio` for one app, started by that app
  when no daemon runs. Stock WPE names a process's windows once (the Wayland app id comes from the program name), so
  WPE-Node's WPE package carries a patch (`nix/patches/wpewebkit-wayland.patch`, to be offered upstream) giving
  each toplevel its own app id; with it, each app's windows in the daemon carry that app's id. Built against a WPE
  without it, the daemon still runs, and its windows all carry `wpe-node`.
- **Software compositors.** A compositor without linux-dmabuf (drawing with pixman, nested in a VM) cannot take the
  DMA-BUFs WebKit draws into, so stock WPE shows nothing there. The patch has the display report no DRM device then,
  and WebKit's web processes draw into shared memory instead.
- **A display switched off.** On a bare screen (WPE's DRM backend, no compositor), stock WPE takes a CRTC that is
  switched off but keeps its mode as already set, skips the modeset that would turn it on, and the kernel then refuses
  every commit. A second patch (`nix/patches/wpewebkit-drm.patch`, also to be offered upstream) counts such a CRTC as
  unset, so the first frame turns it on. It also turns on tap-to-click for touchpads, which libinput leaves off: a
  touchpad with no button (Google Glass's) could otherwise never click.
  Stock WPE also hangs as soon as a second view exists: each view reads page-flip events from the display's one DRM
  fd, and a view that wakes after another took the event blocks in read() for good. The patch reads only when an
  event is still there, and gives the seat (input, cursor) to the view that holds the toplevel rather than to the
  view made last, so an app can switch windows on the one-window screen: hide the shown window, then show the next.
- **Media as Electron plays it.** Pages play audio and video without a user gesture (the host sets the autoplay
  policy to allow and lets video play inline, not only fullscreen). Stock WebKit also requires a gesture for every
  video while the system saves power, so a player opened after the page loaded failed on a laptop or phone in a power
  saver profile; a third patch (`nix/patches/wpewebkit-media.patch`) drops that rule.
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
- **Files a page picks and saves** (`host/src/files.c`). A page's file input goes to the app as a `file_chooser` event,
  which the core answers with the app's open dialog, as Electron shows one; WPE gives the input's accepted types but not
  its extensions. Each download goes to the app (`download_started`) and waits for it: the core puts it to the
  session's `will-download`, then sets where it goes, asks with a save dialog, or cancels it. Links to `blob:` and
  `data:` URLs skip `will-navigate`, since WPE does not say whether a link has a `download` attribute and these are how
  pages save what they made.

### The driver for ordinary desktops

The core's own platform driver (`packages/core/src/node/desktop.ts`), used for every part a desktop's driver leaves
out, so an Electron app on an ordinary Linux desktop needs nothing more. What needs the desktop's services goes through
the host daemon, which already speaks D-Bus with GIO, so Node needs no D-Bus library:

- dialogs, opening files and links, and the trash through the XDG desktop portal and GIO;
- notifications through the desktop's notification service (`org.freedesktop.Notifications`), with buttons, urgency and
  the silent hint; its clicks, buttons and closing come back as `notification_event`s;
- tray items as StatusNotifierItems with a `com.canonical.dbusmenu` menu, each on a bus connection of its own so a
  panel drops it as soon as it goes (`host/src/tray.c`); the icon is passed as a folder and name, so nothing decodes it;
- the count on the app's icon (`app.setBadgeCount`) as `com.canonical.Unity.LauncherEntry.Update` signals naming the
  app's desktop file, which KDE's task manager and Dash to Dock read (`host/src/badge.c`). Docks drop a count
  when its sender goes and may keep one app per sender, so each app has a bus connection of its own for as long as its
  session lasts. They never ask for the count, so it is sent again when a dock takes the name `com.canonical.Unity`;
- power and idle from logind (sleep, shutdown, the session's lock and idle hints) and UPower (battery), sent to every
  app as `power_state` and `power_event` (`host/src/power.c`);
- starting at login as an XDG autostart entry (`$XDG_CONFIG_HOME/autostart/<app>.desktop`), written by the core.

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

The core reaches the desktop, beyond windows and pages, through one TypeScript interface the platform implements
(`packages/core/src/node/driver.ts`). A desktop installs its driver with `use_driver` before the app starts. Every group
is optional: one the driver leaves out is answered by the core's driver for ordinary desktops (below).

| Group         | Calls                                                                       | Electron API                             | Without it                     |
| ------------- | --------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------ |
| dialogs       | `open`, `save`, `message_box`, each with the window it is for               | `dialog`                                 | The daemon's portal dialogs    |
| shell         | `open_external`, `open_path`, `show_item_in_folder`, `trash_item`           | `shell`                                  | The daemon                     |
| notifications | `show(spec, events)`, `close(id)`; events: shown, clicked, action, closed   | `Notification`                           | The daemon's notification call |
| tray          | `create(spec, events)`, `update(spec)`, `destroy(id)`; menus as plain trees | `Tray`, its context `Menu`               | StatusNotifierItem             |
| badge         | `set({ count, desktop_file })`, synchronous; 0 takes the count off          | `app.setBadgeCount`                      | LauncherEntry signals          |
| login_items   | `get`, `set`, synchronous as in Electron                                    | `app.get/setLoginItemSettings`           | XDG autostart entry            |
| idle          | `idle_time`, `locked`, synchronous                                          | `powerMonitor.getSystemIdleTime/State`   | logind's idle and lock hints   |
| power         | `on_battery`, `subscribe(listener)`                                         | `powerMonitor` events, `onBatteryPower`  | logind and UPower              |

The driver is per process: an app run as a worker thread gets its own core, and its platform installs a driver there
that forwards to wherever the desktop answers. Screens, the clipboard and the theme stay with the host daemon, which
already knows them from the display. A desktop that answers `badge` takes an app's count off when the app ends, also
when it crashes, since the core sends no last call. Window roles belong to the host module a desktop loads into the
daemon. Launches reach the app runner through `launch.sock`.

There are two layers of "platform": pixels and input belong to the daemon's WPEPlatform display (the built-in Wayland,
DRM or headless backend, or one a platform supplies); everything above belongs to the platform driver.

- The core's own driver serves ordinary desktops; a desktop installs its own only for the parts it answers itself.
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

WPE-Node's own code is under the Mozilla Public License 2.0, and each source file says so at its top. It was MIT until
2026-12-19, and what was published before then stays MIT. The MPL was chosen because WPE-Node is a runtime for other
people's apps: a change to WPE-Node itself has to stay open, as WebKit's LGPL asks one layer down, while an app that
runs on it keeps whatever license it has. The GPL was ruled out because only GPL-compatible apps could then be shipped
with WPE-Node, and MIT because it lets a changed WPE-Node be closed. No file carries the MPL's "Incompatible With
Secondary Licenses" notice, so GPL apps and desktops can combine with it.

WebKit keeps its LGPL-2.1 and BSD licenses; WPE-Node links the system's WebKit dynamically, which those licenses allow
from code under any license. The patches in `nix/patches/` change WebKit and are under its licenses. A package that
ships WebKit itself (the Nix WPE WebKit package, an armv7 build) carries WebKit's licenses and its source, as Linux
distributions do.

## Roadmap

1. Package WPE WebKit 2.54 for Nix (lean: no GStreamer, no legacy libwpe API), and add the launch hand-off.
2. Define the platform driver API in the core and move today's desktop calls behind it, with a driver for ordinary
   desktops through the host daemon: portals, notifications, StatusNotifierItem, logind and UPower. (Done.)
3. Build the WPE host daemon: a spike that shows a page headless and over Wayland, then port the GJS host's behaviour to
   it, speaking the existing protocol, and retire the GJS host. (Done.)
4. Publish `wpe-node`.
5. armv7l builds for small devices: cross-built in CI (`.github/workflows/cross.yml`), in stages whose jobs run side by
   side and publish as they go, since a cold build outlasts one hosted job. (Built and cached for `aarch64-linux`.)
6. Media: `<video>`, `<audio>`, Media Source Extensions and Web Audio through a lean GStreamer (base, good and libav
   plugins; gst-plugins-bad's libraries only). (Done.) Camera and microphone capture, recording and WebRTC stay off.
7. Packaging beyond Nix (AppImage, Flatpak), so apps can ship WPE-Node where Nix is not used.
8. Later: an optional Chromium sidecar for Chromium-only web APIs (WebUSB, Web Serial,
   File System Access, Web Bluetooth) for the apps that need them.

## History

WPE-Node began as X-WebView, which ran X-Tech Laboratories' apps on Linux phones through a GJS window host on
WebKitGTK. It became its own project so that any Electron app can use it.
