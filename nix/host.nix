# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# wpe-node-host, the shared WPE WebKit UI process. `sanitize = true` builds it with AddressSanitizer and
# UndefinedBehaviorSanitizer for the tests.
{
  lib,
  stdenv,
  meson,
  ninja,
  pkg-config,
  wrapGAppsNoGuiHook,
  glib-networking,
  nodejs,
  mesa,
  shared-mime-info,
  makeFontsConf,
  dejavu_fonts,
  glib,
  dbus,
  json-glib,
  libsoup_3,
  libxkbcommon,
  wayland,
  wpewebkit,
  sanitize ? false,
}:

let
  can_test = stdenv.buildPlatform.canExecute stdenv.hostPlatform;
in

stdenv.mkDerivation {
  pname = "wpe-node-host" + lib.optionalString sanitize "-sanitized";
  version = "0.1.0";
  src = ../host;
  # dev: the host module SDK, the header and pkg-config file a desktop builds its module against (`.#host.dev`).
  outputs = [ "out" "dev" ];

  # The wrapper gives WebKit's network process TLS (glib-networking) and pages a MIME database for file:// URLs.
  nativeBuildInputs = [ meson ninja pkg-config wrapGAppsNoGuiHook ];
  # libxkbcommon: WPE Platform's headers include it, but the WPE package does not propagate it yet.
  buildInputs = [ glib-networking libsoup_3 libxkbcommon shared-mime-info wayland ];
  # The module header includes WPE Platform's and json-glib's, so a module build gets them with the SDK.
  propagatedBuildInputs = [ glib json-glib wpewebkit ];
  # dbus and gdbus: the protocol test serves a tray item on a private session bus and reads it back as a panel would.
  nativeCheckInputs = lib.optionals can_test [ nodejs dbus glib.bin ];

  # wrapGAppsHook adds only GSettings schemas and GIO modules: the MIME database goes last in XDG_DATA_DIRS, so a
  # system without one (a minimal board image) still types an app's file:// pages, and a system's own comes first.
  preFixup = ''
    gappsWrapperArgs+=(--suffix XDG_DATA_DIRS : ${shared-mime-info}/share)
    # The GStreamer plugins pages play media with; WebKit's web processes inherit the path from the host.
    gappsWrapperArgs+=(--prefix GST_PLUGIN_SYSTEM_PATH_1_0 : ${lib.makeSearchPath "lib/gstreamer-1.0" (wpewebkit.gstreamer_plugins or [ ])})
  '';

  mesonFlags = lib.optionals sanitize [ "-Db_sanitize=address,undefined" "-Db_lundef=false" ];

  # The protocol test runs the daemon with WPE's headless backend; WebKit's own processes need a writable home. A cross
  # build cannot run it, and leaves out what only the test reads (Mesa would bring LLVM for the other platform).
  doCheck = can_test;
  mesonCheckFlags = [ "--verbose" ];
  preCheck = lib.optionalString can_test ''
    export HOME=$TMPDIR
    # The build sandbox has no GPU and no /run/opengl-driver: WebKit draws with Skia on the CPU, and Mesa's software
    # EGL on its surfaceless platform stands in for the display.
    export WEBKIT_SKIA_ENABLE_CPU_RENDERING=1 LIBGL_ALWAYS_SOFTWARE=1 EGL_PLATFORM=surfaceless
    export __EGL_VENDOR_LIBRARY_FILENAMES=${mesa}/share/glvnd/egl_vendor.d/50_mesa.json
    export LIBGL_DRIVERS_PATH=${mesa}/lib/dri GBM_BACKENDS_PATH=${mesa}/lib/gbm
    # Nor a MIME database (file:// pages would load as plain text) or a font configuration.
    export XDG_DATA_DIRS=${shared-mime-info}/share FONTCONFIG_FILE=${makeFontsConf { fontDirectories = [ dejavu_fonts ]; }}
  '' + lib.optionalString (can_test && sanitize) ''
    export ASAN_OPTIONS=detect_leaks=0:abort_on_error=1
    export UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1
  '';

  meta = {
    description = "WPE-Node's host daemon: one WPE WebKit UI process for every running app";
    license = lib.licenses.mpl20;
    mainProgram = "wpe-node-host";
    platforms = lib.platforms.linux;
  };
}
