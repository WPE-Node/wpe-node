{
  description = "WPE-Node — runs Electron apps on the system WebKit";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachSystem [ "x86_64-linux" "aarch64-linux" ] (system:
      let
        pkgs = import nixpkgs { inherit system; };
        nodejs = pkgs.nodejs_24;

        wpe_node = pkgs.buildNpmPackage {
          pname = "wpe-node";
          version = (builtins.fromJSON (builtins.readFile ./package.json)).version;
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
            npm run build
            runHook postBuild
          '';

          # The wrapper stands where the electron binary would, so the app's daemon and relaunches run through it too.
          # Node's OpenSSL looks for the system's certificates in its own store path, which holds none, so it is sent to
          # the system's folder, where NixOS also keeps the authorities its configuration adds.
          installPhase = ''
            runHook preInstall
            npm prune --omit=dev --ignore-scripts
            mkdir -p $out/lib/wpe-node
            cp -r dist node_modules package.json $out/lib/wpe-node/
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
            description = "Runs Electron apps on the system WebKit";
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
      in
      {
        packages.default = wpe_node;

        lib = { inherit wrap_app; };

        devShells.default = pkgs.mkShell {
          packages = [ nodejs pkgs.gjs ];
          inputsFrom = [ wpe_node ];
        };
      });
}
