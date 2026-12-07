# wpe-node

A lightweight drop-in replacement for Electron on Linux: runs an Electron app's main process, preload and page unchanged
on the system's WebKit and Node. See the [project README](https://github.com/WPE-Node/wpe-node#readme) for usage, the
Electron API it covers and packaging with Nix.

## Installing

```sh
npm install wpe-node
```

The package holds the Node side. Windows are drawn by `wpe-node-host`, a small C program on WPE WebKit 2.54 with the
WPE Platform API, which npm does not install:

- With Nix: `nix profile install github:WPE-Node/wpe-node#host` (WPE WebKit comes from the project's binary cache).
- Otherwise: build `host/` from the repository with Meson against your system's WPE WebKit 2.54.

WPE-Node looks for `wpe-node-host` on `PATH`; set `WPE_NODE_HOST` to use one elsewhere. Node 24 or newer is needed.
