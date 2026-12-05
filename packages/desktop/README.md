# @wpe-node/desktop

WPE-Node's platform driver for ordinary Linux desktops. WPE-Node's core calls a platform driver for everything outside
the page: dialogs, notifications, the status item, clipboard, theme, displays, autostart and how an app's main code is
run. This package answers those calls on a Wayland desktop through XDG desktop portals, StatusNotifierItem and the
desktop's own services.

Not written yet: the platform driver API it implements is the next step (see [the design notes](../../docs/design.md)).
Until then the core answers these calls itself, as it always has. The package stays private until it has a first
release, which follows the core's.
