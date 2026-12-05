{
  description = "WPE-Node — a lightweight drop-in replacement for Electron on Linux";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  # WPE WebKit is in no public cache, so its builds are published as signed release assets (scripts/publish_nix_cache.sh).
  nixConfig = {
    extra-substituters = [ "https://github.com/WPE-Node/wpe-node/releases/download/nix-cache" ];
    extra-trusted-public-keys = [ "wpe-node-1:pF0NnI4/p/bLlYNRqxS3brafH5XasCEh8PA/WUTjO7c=" ];
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachSystem [ "x86_64-linux" "aarch64-linux" ] (system:
      let
        pkgs = import nixpkgs { inherit system; };
        nodejs = pkgs.nodejs_24;

        wpe_node = pkgs.buildNpmPackage {
          pname = "wpe-node";
          version = (builtins.fromJSON (builtins.readFile ./packages/core/package.json)).version;
          src = self;

          # Read from package-lock.json, so there is no deps hash to keep in step with it.
          npmDeps = pkgs.importNpmLock { npmRoot = ./.; };
          npmConfigHook = pkgs.importNpmLock.npmConfigHook;
          inherit nodejs;

          nativeBuildInputs = with pkgs; [ makeWrapper wrapGAppsHook3 gobject-introspection ];

          # The window host's libraries, TLS for WebKit's network process, and the GStreamer plugins pages play media with.
          buildInputs = with pkgs; [
            gjs
            gtk3
            webkitgtk_4_1
            glib-networking
            gsettings-desktop-schemas
            gst_all_1.gstreamer
            gst_all_1.gst-plugins-base
            gst_all_1.gst-plugins-good
            gst_all_1.gst-libav
          ];

          buildPhase = ''
            runHook preBuild
            npm run build --workspace packages/core
            runHook postBuild
          '';

          # The wrapper stands where the electron binary would, so the app's daemon and relaunches run through it too.
          # Node's OpenSSL looks for the system's certificates in its own store path, which holds none, so it is sent to
          # the system's folder, where NixOS also keeps the authorities its configuration adds.
          installPhase = ''
            runHook preInstall
            rm -rf node_modules
            npm ci --omit=dev --ignore-scripts --workspace packages/core
            rm -rf node_modules/wpe-node node_modules/@wpe-node node_modules/.bin
            mkdir -p $out/lib/wpe-node
            cp -r packages/core/dist packages/core/package.json node_modules $out/lib/wpe-node/
            makeWrapper ${nodejs}/bin/node $out/bin/wpe-node \
              --add-flags $out/lib/wpe-node/dist/node/cli.js \
              --set WPE_NODE_GJS ${pkgs.gjs}/bin/gjs \
              --set WPE_NODE_LAUNCHER $out/bin/wpe-node \
              --set-default SSL_CERT_DIR /etc/ssl/certs
            runHook postInstall
          '';

          # The GTK wrapping is added to the one wrapper rather than layered as a second script.
          dontWrapGApps = true;
          postFixup = ''
            wrapProgram $out/bin/wpe-node "''${gappsWrapperArgs[@]}"
          '';

          meta = {
            description = "A lightweight drop-in replacement for Electron on Linux";
            license = pkgs.lib.licenses.mit;
            mainProgram = "wpe-node";
            platforms = [ "x86_64-linux" "aarch64-linux" ];
          };
        };

        # An Electron app packaged to run on WPE-Node: `app` is a folder holding the built app, such as an app package's lib/<name>.
        # The folder is copied rather than referenced, so the app package's own Electron is not carried along. `share` is a
        # package whose desktop files and icons are copied, `environment` adds variables and `path` adds tools to the PATH.
        wrap_app = { name, app, share ? null, environment ? { }, path ? [ ] }:
          let
            inherit (pkgs) lib;
            environment_flags = lib.concatStringsSep " " (lib.mapAttrsToList (key: value: "--set ${key} ${lib.escapeShellArg value}") environment);
            path_flags = lib.optionalString (path != [ ]) "--prefix PATH : ${lib.makeBinPath path}";
          in
          pkgs.runCommand name {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = name;
          } ''
            mkdir -p $out/bin $out/lib $out/share/wpe-node
            cp -r --no-preserve=mode ${app} $out/lib/${name}
            ${wpe_node}/bin/wpe-node --bundle-into $out/share/wpe-node/preloads $out/lib/${name}
            makeWrapper ${wpe_node}/bin/wpe-node $out/bin/${name} \
              --set WPE_NODE_PACKAGED_APP $out/lib/${name} \
              --set WPE_NODE_LAUNCHER $out/bin/${name} \
              --set WPE_NODE_PRELOADS $out/share/wpe-node/preloads \
              ${environment_flags} ${path_flags}
            ${lib.optionalString (share != null) ''
              for folder in applications icons; do
                if [ -d ${share}/share/$folder ]; then cp -r --no-preserve=mode ${share}/share/$folder $out/share/; fi
              done
            ''}
          '';

        # WPE WebKit for the host daemon; nixpkgs has none.
        wpewebkit = pkgs.callPackage ./nix/wpewebkit.nix { };
        host = pkgs.callPackage ./nix/host.nix { inherit wpewebkit; };
        host_sanitized = host.override { sanitize = true; };
      in
      {
        packages.default = wpe_node;
        packages.wpewebkit = wpewebkit;
        packages.host = host;
        checks.host_sanitized = host_sanitized;

        lib = { inherit wrap_app; };

        devShells.default = pkgs.mkShell {
          packages = [ nodejs pkgs.gjs ];
          inputsFrom = [ wpe_node ];
        };
      });
}
