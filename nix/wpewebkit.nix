# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

# WPE WebKit, the GTK-free port of WebKit, built lean for WPE-Node's host daemon: the daemon is C on the WPE Platform API,
# so there is no GObject introspection, and pages get no speech, spellcheck, accessibility bridge or sandbox. Media
# (<video>, <audio>, Media Source Extensions, Web Audio) plays through a lean GStreamer (gstreamer.nix); camera and
# microphone capture, recording, WebRTC, WebCodecs and encrypted media stay off. The WPE Platform API draws through Wayland, straight to the screen (DRM) or offscreen (headless).
{
  lib,
  clangStdenv,
  fetchurl,
  bison,
  cmake,
  gettext,
  gperf,
  ninja,
  perl,
  pkg-config,
  python3,
  ruby,
  unifdef,
  wayland-scanner,
  glib,
  harfbuzzFull,
  libsysprof-capture,
  icu,
  libjpeg,
  libepoxy,
  libgcrypt,
  libgpg-error,
  libsoup_3,
  libtasn1,
  libxkbcommon,
  libxml2,
  libxslt,
  libpng,
  sqlite,
  libwebp,
  zlib,
  freetype,
  fontconfig,
  woff2,
  lcms2,
  hyphen,
  libinput,
  systemdLibs,
  wayland,
  wayland-protocols,
  libdrm,
  libgbm,
  gst_all_1,
  orc,
}:

let
  gstreamer = import ./gstreamer.nix { inherit gst_all_1 orc; };
in

clangStdenv.mkDerivation (finalAttrs: {
  pname = "wpewebkit";
  version = "2.54.3";

  outputs = [
    "out"
    "dev"
  ];

  src = fetchurl {
    url = "https://wpewebkit.org/releases/wpewebkit-${finalAttrs.version}.tar.xz";
    hash = "sha256-eHr9Mq4j6sBhYhRlOQ9EpGLodKnrq6C2VSHXI3+opeQ=";
  };

  # One process showing many apps' windows: an app id per toplevel, and wlr-layer-shell surfaces for desktop shells
  # (panels, docks, backgrounds). Written to be offered upstream.
  patches = [ ./patches/wpewebkit-wayland.patch ./patches/wpewebkit-drm.patch ./patches/wpewebkit-media.patch ];

  nativeBuildInputs = [
    bison
    cmake
    gettext
    gperf
    ninja
    perl
    pkg-config
    python3
    ruby
    unifdef
    wayland-scanner
    glib # for gdbus-codegen and glib-mkenums
  ];

  buildInputs = [
    harfbuzzFull
    libsysprof-capture
    icu
    libjpeg
    libepoxy
    libgcrypt
    libgpg-error
    libtasn1
    libxml2
    libxslt
    libpng
    sqlite
    libwebp
    zlib
    freetype
    fontconfig
    woff2
    lcms2
    hyphen
    libinput
    systemdLibs # libudev, for the DRM platform's input
    wayland
    wayland-protocols
    libdrm
    libgbm
  ] ++ gstreamer.build;

  # WPE Platform's public headers include xkbcommon's, and its Wayland headers wayland-client's.
  propagatedBuildInputs = [
    glib
    libsoup_3
    libxkbcommon
    wayland
  ];

  cmakeFlags = [
    "-DPORT=WPE"
    "-DENABLE_WPE_PLATFORM=ON"
    "-DENABLE_WPE_PLATFORM_DRM=ON"
    "-DENABLE_WPE_PLATFORM_HEADLESS=ON"
    "-DENABLE_WPE_PLATFORM_WAYLAND=ON"
    "-DENABLE_WPE_LEGACY_API=OFF"
    "-DENABLE_INTROSPECTION=OFF"
    "-DENABLE_DOCUMENTATION=OFF"
    "-DENABLE_MINIBROWSER=OFF"
    "-DENABLE_WEBDRIVER=OFF"
    "-DENABLE_BUBBLEWRAP_SANDBOX=OFF"
    "-DENABLE_SPELLCHECK=OFF"
    "-DENABLE_SPEECH_SYNTHESIS=OFF"
    "-DENABLE_JOURNALD_LOG=OFF"
    "-DUSE_GSTREAMER=ON"
    "-DENABLE_MEDIA_STREAM=OFF"
    "-DENABLE_MEDIA_RECORDER=OFF"
    "-DENABLE_WEB_RTC=OFF"
    "-DENABLE_WEB_CODECS=OFF"
    "-DENABLE_ENCRYPTED_MEDIA=OFF"
    "-DUSE_ATK=OFF"
    "-DUSE_AVIF=OFF"
    "-DUSE_JPEGXL=OFF"
    "-DUSE_LIBBACKTRACE=OFF"
  ];

  postPatch = ''
    patchShebangs .
  '';

  requiredSystemFeatures = [ "big-parallel" ];

  # The plugins pages play media with, for the host's wrapper to put on GStreamer's path.
  passthru.gstreamer_plugins = gstreamer.plugins;
  passthru.gstreamer = gstreamer.packages;

  meta = {
    description = "Web content rendering engine, WPE port, built lean for WPE-Node";
    homepage = "https://wpewebkit.org/";
    license = lib.licenses.bsd2;
    platforms = lib.platforms.linux;
  };
})
