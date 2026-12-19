# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

{
  description = "WPE-Node — a lightweight drop-in replacement for Electron on Linux";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  # WPE WebKit is in no public cache, so its builds are published as signed release assets (scripts/publish_nix_cache.sh).
  nixConfig = {
    extra-substituters = [
      "https://github.com/WPE-Node/wpe-node/releases/download/nix-cache"
      # The armv7l cross builds and their dependency tree (.github/workflows/cross.yml).
      "https://github.com/WPE-Node/wpe-node/releases/download/nix-cache-armv7l"
      # What only the armv7l media plugins need, kept apart since a release holds at most 1000 files.
      "https://github.com/WPE-Node/wpe-node/releases/download/nix-cache-armv7l-media"
    ];
    extra-trusted-public-keys = [ "wpe-node-1:pF0NnI4/p/bLlYNRqxS3brafH5XasCEh8PA/WUTjO7c=" ];
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachSystem [ "x86_64-linux" "aarch64-linux" ] (system:
      let
        pkgs = import nixpkgs { inherit system; };

        # WPE-Node's packages for one platform: `pkgs` is either this system's own set or a cross set, whose build tools
        # run here (buildPackages) and whose results run on the other platform.
        packages_for = pkgs:
          let
            nodejs = pkgs.nodejs_24;
            build_nodejs = pkgs.buildPackages.nodejs_24;

            wpe_node = pkgs.buildNpmPackage {
              pname = "wpe-node";
              version = (builtins.fromJSON (builtins.readFile ./packages/core/package.json)).version;
              src = self;

              # Read from package-lock.json, so there is no deps hash to keep in step with it.
              npmDeps = pkgs.buildPackages.importNpmLock { npmRoot = ./.; };
              npmConfigHook = pkgs.buildPackages.importNpmLock.npmConfigHook;
              # The build runs here; the wrapper starts the platform's own Node.
              nodejs = build_nodejs;

              nativeBuildInputs = [ pkgs.buildPackages.makeWrapper ];
              # So the fixup points the package's #! lines at the platform's Node, not the build machine's.
              buildInputs = [ nodejs ];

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
                  --set-default WPE_NODE_HOST ${host}/bin/wpe-node-host \
                  --set WPE_NODE_LAUNCHER $out/bin/wpe-node \
                  --set-default SSL_CERT_DIR /etc/ssl/certs
                runHook postInstall
              '';

              meta = {
                description = "A lightweight drop-in replacement for Electron on Linux";
                license = pkgs.lib.licenses.mpl20;
                mainProgram = "wpe-node";
                platforms = [ "x86_64-linux" "aarch64-linux" "armv7l-linux" ];
              };
            };

            # WPE WebKit for the host daemon; nixpkgs has none.
            wpewebkit = pkgs.callPackage ./nix/wpewebkit.nix { };
            host = pkgs.callPackage ./nix/host.nix { inherit wpewebkit; };
          in
          { inherit nodejs wpe_node wpewebkit host; };

        native = packages_for pkgs;
        inherit (native) nodejs wpe_node wpewebkit host;
        host_sanitized = host.override { sanitize = true; };

        # 32-bit Arm boards and older devices (such as Google Glass): cross-built, since no public cache has armv7l
        # packages and GitHub has no 32-bit Arm runners. CI builds them on aarch64 and publishes the results.
        armv7l_pkgs = import nixpkgs { localSystem = system; crossSystem = nixpkgs.lib.systems.examples.armv7l-hf-multiplatform; };
        armv7l = packages_for armv7l_pkgs;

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
        # The Node WPE-Node runs on, for a program (a desktop session, say) that uses the core as a library.
        packages.nodejs = nodejs;
        packages.nodejs-armv7l = armv7l.nodejs;
        packages.wpewebkit = wpewebkit;
        packages.host = host;
        packages.wpe-node-armv7l = armv7l.wpe_node;
        packages.wpewebkit-armv7l = armv7l.wpewebkit;
        packages.host-armv7l = armv7l.host;
        # The whole armv7l package set, so CI can build WebKit's dependencies in parallel jobs before WebKit itself.
        legacyPackages.armv7l = armv7l_pkgs;
        checks.host_sanitized = host_sanitized;

        lib = { inherit wrap_app; };

        devShells.default = pkgs.mkShell {
          packages = [ nodejs host ];
          inputsFrom = [ wpe_node ];
        };
      });
}
